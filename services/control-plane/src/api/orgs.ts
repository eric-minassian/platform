/** Orgs: who manages which apps, and the platform members who can be put in one. */
import { findMember, type OrgMember } from '@ericminassian/platform-core';
import {
  type ApiError,
  Conflict,
  Forbidden,
  type MemberPrincipal,
  PlatformApi,
} from '@ericminassian/platform-core/platform-api';
import { DateTime, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { StageAccess } from '../access.ts';
import {
  canCreateOrg,
  canDeleteOrg,
  canManageOrg,
  canRemoveOrgMember,
  canSeeOrg,
  canSetOrgMember,
  check,
} from '../authz.ts';
import { Settings } from '../config.ts';
import { type OrgItem, type OrgPatch, Store } from '../store.ts';
import { Access, publicOrg } from './access.ts';

/** A new org with `by` as its owner (pure). */
export const newOrg = (name: string, by: string, at: string, description?: string): OrgItem => ({
  name,
  ...(description ? { description } : {}),
  members: [{ github: by, role: 'owner', addedAt: at, addedBy: by }],
  apps: [],
  createdBy: by,
  createdAt: at,
  version: 1,
});

/** Times an org's change is read and tried again when someone else changed it first. */
const ATTEMPTS = 5;

export const OrgsLive = HttpApiBuilder.group(
  PlatformApi,
  'orgs',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const settings = yield* Settings;
    const store = yield* Store;
    const stageAccess = yield* StageAccess;
    const now = Effect.map(DateTime.now, DateTime.formatIso);

    /**
     * Applies what `decide` makes of the org as it is: read consistently,
     * written only if nobody changed it meanwhile, and decided again if
     * someone did.
     */
    const change = Effect.fnUntraced(function* (
      name: string,
      decide: (org: OrgItem, me: MemberPrincipal) => Effect.Effect<OrgPatch, ApiError>,
    ) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const { org, member } = yield* access.memberOrg(name, true);
        const patch = yield* decide(org, member);
        const next = yield* store.updateOrg(name, org.version, patch);
        if (Option.isSome(next)) return next.value;
      }
      return yield* new Conflict({ code: 'changed', message: `${name} kept changing; try again` });
    });

    return handlers.handleAll({
      members: () =>
        Effect.as(
          access.member,
          settings.platform.members.map(({ github, role }) => ({ github, role })),
        ),

      list: () =>
        Effect.gen(function* () {
          const [me, orgs] = yield* Effect.all([access.member, store.listOrgs], { concurrency: 'unbounded' });
          return orgs
            .filter((o) => canSeeOrg(me, o))
            .map(publicOrg)
            .toSorted((a, b) => a.name.localeCompare(b.name));
        }),

      create: ({ payload }) =>
        Effect.gen(function* () {
          const me = yield* access.member;
          const name = payload.name;
          yield* check(canCreateOrg(me, name, settings.platform));
          const org = newOrg(name, me.github, yield* now, payload.description?.trim());
          yield* store
            .createOrg(org)
            .pipe(
              Effect.catchTag('AlreadyExists', () =>
                Effect.fail(new Conflict({ code: 'exists', message: `org ${name} already exists` })),
              ),
            );
          return publicOrg(org);
        }),

      get: ({ params }) => Effect.map(access.memberOrg(params.org), ({ org }) => publicOrg(org)),

      update: ({ params, payload }) =>
        Effect.map(
          change(params.org, (org, me) =>
            canManageOrg(me, org)
              ? Effect.succeed({
                  ...(payload.description !== undefined
                    ? { description: payload.description.trim() || undefined }
                    : {}),
                  ...(payload.github !== undefined ? { github: payload.github ?? undefined } : {}),
                })
              : Effect.fail(
                  new Forbidden({ code: 'owners_only', message: `only owners of ${org.name} can change it` }),
                ),
          ),
          publicOrg,
        ),

      remove: ({ params }) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
            const { org, member } = yield* access.memberOrg(params.org, true);
            yield* check(canDeleteOrg(member, org));
            // Refused when it changed or gained an app since the read: read again and decide again.
            if (yield* store.deleteOrg(org.name, org.version)) return yield* Effect.void;
          }
          return yield* new Conflict({ code: 'changed', message: `${params.org} kept changing; try again` });
        }),

      setMember: ({ params, payload }) =>
        Effect.map(
          change(params.org, (org, me) =>
            Effect.gen(function* () {
              yield* check(canSetOrgMember(me, org, params.github, payload.role, settings.platform));
              const existing = org.members.find(
                (m) => m.github.toLowerCase() === params.github.toLowerCase(),
              );
              const member: OrgMember = existing
                ? { ...existing, role: payload.role }
                : {
                    // As platform.config.ts spells it.
                    github: findMember(settings.platform, params.github)?.github ?? params.github,
                    role: payload.role,
                    addedAt: yield* now,
                    addedBy: me.github,
                  };
              return {
                members: existing
                  ? org.members.map((m) => (m === existing ? member : m))
                  : [...org.members, member],
              };
            }),
          ),
          publicOrg,
        ),

      removeMember: ({ params }) =>
        Effect.gen(function* () {
          const left = yield* change(params.org, (org, me) =>
            Effect.as(check(canRemoveOrgMember(me, org, params.github)), {
              members: org.members.filter((m) => m.github.toLowerCase() !== params.github.toLowerCase()),
            }),
          );
          // They may hold cookies for its apps' protected stages: new keys end them.
          yield* Effect.forEach(left.apps, (app) => stageAccess.renew(app), { discard: true }).pipe(
            Effect.orDie,
          );
        }),
    });
  }),
);
