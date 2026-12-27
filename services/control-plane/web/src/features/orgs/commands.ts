/**
 * Writes on orgs: making one, describing it and linking its GitHub account,
 * deleting it, and adding, re-roling and removing its members. Each reads the
 * orgs again after (`OrgsTag`); one that can change which apps a viewer sees
 * reads the apps too.
 */
import { CreateOrgRequest, OrgRecord, OrgRole, UpdateOrgRequest } from '@ericminassian/platform-core';
import { Effect, Layer, Schema } from 'effect';
import { Command } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../../api/ConsoleClient.ts';
import { AppsTag, OrgsTag } from '../../queries/window.ts';

export class CreateOrg extends Command.Service<CreateOrg>()('console/orgs/CreateOrg', {
  args: { payload: CreateOrgRequest },
  success: OrgRecord,
  error: ApiFailure,
  invalidates: () => [OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ payload }) =>
          call(api.orgs.create({ payload })),
    ),
  );
}

export class UpdateOrg extends Command.Service<UpdateOrg>()('console/orgs/UpdateOrg', {
  args: { org: Schema.String, payload: UpdateOrgRequest },
  success: OrgRecord,
  error: ApiFailure,
  invalidates: () => [OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ org, payload }) =>
          call(api.orgs.update({ params: { org }, payload })),
    ),
  );
}

/** Only an org with no apps can go. */
export class RemoveOrg extends Command.Service<RemoveOrg>()('console/orgs/RemoveOrg', {
  args: { org: Schema.String },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ org }) =>
          Effect.asVoid(call(api.orgs.remove({ params: { org } }))),
    ),
  );
}

/** Adds a platform member to the org, or changes their role there. */
export class SetMember extends Command.Service<SetMember>()('console/orgs/SetMember', {
  args: { org: Schema.String, github: Schema.String, role: OrgRole },
  success: OrgRecord,
  error: ApiFailure,
  invalidates: () => [OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ org, github, role }) =>
          call(api.orgs.setMember({ params: { org, github }, payload: { role } })),
    ),
  );
}

/** Removes a member (or the viewer, leaving): the org's apps may drop out of their list. */
export class RemoveMember extends Command.Service<RemoveMember>()('console/orgs/RemoveMember', {
  args: { org: Schema.String, github: Schema.String },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [OrgsTag, AppsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ org, github }) =>
          Effect.asVoid(call(api.orgs.removeMember({ params: { org, github } }))),
    ),
  );
}

export const OrgCommandsLive = Layer.mergeAll(
  CreateOrg.layer,
  UpdateOrg.layer,
  RemoveOrg.layer,
  SetMember.layer,
  RemoveMember.layer,
);
