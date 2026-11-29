/**
 * `platform.config.ts` at the repo root: the platform's own settings and its
 * member allowlist. Members are GitHub usernames; inviting someone is a PR
 * plus a platform deploy. No emails or account ids here (the repo is public).
 */
import { Schema } from 'effect';
import { type Hosts, hostsErrors } from './hosts.ts';

export const MemberRole = Schema.Literals(['admin', 'member']);
export type MemberRole = typeof MemberRole.Type;

/** Someone who may sign in to the console and the CLI. */
export interface Member {
  /** GitHub username, matched without case. */
  github: string;
  /** `admin`, or `member`: a member's apps count against `limits.appsPerMember`. */
  role: MemberRole;
}

export interface PlatformConfig {
  /** Apps are served at `<app>.<domain>` (prod) and `<app>--<stage>.<domain>`. */
  domain: string;
  /** The AWS region everything runs in. */
  region: string;
  /** Zone delegated to the platform account (console, edge, login). */
  zone: string;
  /** Where the console is served. */
  consoleHost: string;
  /** Root-zone `*` CNAME target; alias to the router distribution. */
  edgeHost: string;
  /** Cognito managed login custom domain for app end users. */
  loginHost: string;
  /**
   * The platform's own repo, whose GitHub Actions deploy it.
   * `ownerId`/`repoId` are the numeric GitHub ids (public). Repos created with
   * GitHub's immutable OIDC subject claims sign tokens as
   * `repo:<owner>@<ownerId>/<repo>@<repoId>:...`, so roles that trust GitHub
   * Actions need them (see `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`).
   */
  github: {
    /** The platform repo's owner. */
    owner: string;
    /** The platform repo's name. */
    repo: string;
    /** The owner's numeric GitHub id. */
    ownerId: number;
    /** The repo's numeric GitHub id. */
    repoId: number;
  };
  /** Who may sign in. */
  members: Member[];
  /** Names that already exist in the root zone (delegated or static records). */
  reservedAppNames: string[];
  /**
   * Names beyond `<app>.<domain>` the edge serves (`hosts.ts`): an app's prod
   * stage, which then has the first such host as its public URL, or a
   * redirect. The root zone points each at the edge (eric-minassian/aws); the
   * apex also needs the edge certificate and distribution, which follow it.
   */
  hosts?: Hosts;
  /** Preview stages untouched for this long are destroyed by the reaper. */
  previewTtlDays: number;
  /** What one member, app or client may use. */
  limits: {
    /** Apps a member may create; admins have no limit. */
    appsPerMember: number;
    /** Stages one app may have, prod and previews together. */
    stagesPerApp: number;
    /** Highest `email.dailyLimit` an app may declare (recipients per UTC day). */
    emailsPerDay: number;
    /**
     * The edge floor's limit for every app: requests one client (IP address)
     * may send one host per minute before the edge answers 429 for a while.
     * Enforced only while the floor is on (`edgeFloorAt`); apps set finer
     * limits with `RateLimits`.
     */
    edgeRequestsPerMinute?: number;
    /**
     * Requests per minute across the whole edge, every app together, that
     * turn the floor on: the control plane attaches an AWS WAF web ACL with
     * the `edgeRequestsPerMinute` rule, and removes it after an hour under
     * this rate. Set both or neither; without them there is no floor.
     */
    edgeFloorAt?: number;
    /** Sessions one stage records for replay per UTC day (`analytics.replay`). Default 1,000. */
    replaySessionsPerDay?: number;
  };
  /** How long stages keep what they record. */
  telemetry: {
    /** Days a stage's log groups (its requests, jobs, logs and spans) are kept. */
    logRetentionDays: {
      /** For prod. */
      prod: number;
      /** For every other stage. */
      other: number;
    };
    /**
     * How long a stage's browser log group (analytics' raw lines: sessions,
     * funnels, retention) is kept. Default prod 90, other 7. Rollups keep
     * their own resolutions' times.
     */
    analyticsRetentionDays?: {
      /** For prod. */
      prod: number;
      /** For every other stage. */
      other: number;
    };
  };
}

/** Defaults for the optional limits and retention above. */
export const REPLAY_SESSIONS_PER_DAY = 1_000;
export const ANALYTICS_RETENTION_DAYS = { prod: 90, other: 7 } as const;
/** How long replay chunks are kept (the replay bucket's lifecycle rule). */
export const REPLAY_RETENTION_DAYS = 30;

/**
 * The default export of `platform.config.ts`. Returns the config unchanged
 * after checking what types can't: the edge floor's limits (both or neither,
 * `edgeRequestsPerMinute` at least 10), `hosts`, and that no member is listed
 * twice. A problem throws when the file is evaluated.
 */
export function definePlatformConfig(config: PlatformConfig): PlatformConfig {
  const { edgeRequestsPerMinute: perClient, edgeFloorAt: at } = config.limits;
  // WAF's rate-based rules count from 10 requests.
  if (perClient !== undefined && (!Number.isSafeInteger(perClient) || perClient < 10))
    throw new Error(`limits.edgeRequestsPerMinute must be an integer of at least 10, not ${perClient}`);
  if (at !== undefined && (!Number.isSafeInteger(at) || at < 1))
    throw new Error(`limits.edgeFloorAt must be a positive integer, not ${at}`);
  // One without the other is a floor that never turns on, or one with no limit to enforce.
  if ((perClient === undefined) !== (at === undefined))
    throw new Error('limits.edgeRequestsPerMinute and limits.edgeFloorAt are set together, or neither');
  const hostErrors = hostsErrors(config.hosts ?? {}, config.domain, config.reservedAppNames);
  if (hostErrors.length) throw new Error(hostErrors.join('\n'));
  const seen = new Set<string>();
  for (const m of config.members) {
    const key = m.github.toLowerCase();
    if (seen.has(key)) throw new Error(`duplicate member ${m.github}`);
    seen.add(key);
  }
  return config;
}

export function findMember(config: PlatformConfig, github: string): Member | undefined {
  return config.members.find((m) => m.github.toLowerCase() === github.toLowerCase());
}
