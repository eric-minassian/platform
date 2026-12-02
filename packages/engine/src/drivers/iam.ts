import {
  AttachRolePolicyCommand,
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePermissionsBoundaryCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetRoleCommand,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  PutRolePermissionsBoundaryCommand,
  PutRolePolicyCommand,
  TagRoleCommand,
  UpdateAssumeRolePolicyCommand,
} from '@aws-sdk/client-iam';
import { Effect } from 'effect';
import { send } from '../aws.ts';
import { ignoreNotFound } from '../errors.ts';
import { type PolicyDocument, samePolicy, tagList } from '../util.ts';

export interface RoleSpec {
  name: string;
  path?: string;
  description?: string;
  trust: PolicyDocument;
  /** Inline policies by name; inline policies not listed are removed. */
  inlinePolicies?: Record<string, PolicyDocument>;
  managedPolicyArns?: string[];
  boundaryArn?: string;
  tags?: Record<string, string>;
  maxSessionDurationSeconds?: number;
}

export interface RoleState {
  arn: string;
  name: string;
  created: boolean;
}

export const ensureRole = Effect.fn('ensureRole')(
  function* (spec: RoleSpec) {
    const existing = yield* ignoreNotFound(send('iam', new GetRoleCommand({ RoleName: spec.name })));
    let arn: string;
    let created = false;
    if (!existing?.Role) {
      const res = yield* send(
        'iam',
        new CreateRoleCommand({
          RoleName: spec.name,
          Path: spec.path ?? '/',
          Description: spec.description,
          AssumeRolePolicyDocument: JSON.stringify(spec.trust),
          PermissionsBoundary: spec.boundaryArn,
          MaxSessionDuration: spec.maxSessionDurationSeconds,
          Tags: spec.tags ? tagList(spec.tags) : undefined,
        }),
      );
      arn = res.Role!.Arn!;
      created = true;
      yield* Effect.logInfo('created role');
    } else {
      const role = existing.Role;
      arn = role.Arn!;
      if (!samePolicy(role.AssumeRolePolicyDocument, spec.trust)) {
        yield* send(
          'iam',
          new UpdateAssumeRolePolicyCommand({
            RoleName: spec.name,
            PolicyDocument: JSON.stringify(spec.trust),
          }),
        );
      }
      const currentBoundary = role.PermissionsBoundary?.PermissionsBoundaryArn;
      if (spec.boundaryArn && currentBoundary !== spec.boundaryArn) {
        yield* send(
          'iam',
          new PutRolePermissionsBoundaryCommand({
            RoleName: spec.name,
            PermissionsBoundary: spec.boundaryArn,
          }),
        );
      } else if (!spec.boundaryArn && currentBoundary) {
        yield* send('iam', new DeleteRolePermissionsBoundaryCommand({ RoleName: spec.name }));
      }
      if (spec.tags)
        yield* send('iam', new TagRoleCommand({ RoleName: spec.name, Tags: tagList(spec.tags) }));
    }

    const wanted = spec.inlinePolicies ?? {};
    for (const [policyName, doc] of Object.entries(wanted)) {
      yield* send(
        'iam',
        new PutRolePolicyCommand({
          RoleName: spec.name,
          PolicyName: policyName,
          PolicyDocument: JSON.stringify(doc),
        }),
      );
    }
    const listed = yield* send('iam', new ListRolePoliciesCommand({ RoleName: spec.name }));
    for (const name of listed.PolicyNames ?? []) {
      if (!(name in wanted))
        yield* send('iam', new DeleteRolePolicyCommand({ RoleName: spec.name, PolicyName: name }));
    }

    if (spec.managedPolicyArns) {
      const attached = yield* send('iam', new ListAttachedRolePoliciesCommand({ RoleName: spec.name }));
      const have = new Set((attached.AttachedPolicies ?? []).map((p) => p.PolicyArn!));
      for (const p of spec.managedPolicyArns) {
        if (!have.has(p))
          yield* send('iam', new AttachRolePolicyCommand({ RoleName: spec.name, PolicyArn: p }));
      }
      for (const p of have) {
        if (!spec.managedPolicyArns.includes(p))
          yield* send('iam', new DetachRolePolicyCommand({ RoleName: spec.name, PolicyArn: p }));
      }
    }
    return { arn, name: spec.name, created } satisfies RoleState;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `role ${spec.name}` }),
);

export const deleteRole = Effect.fn('deleteRole')(
  function* (name: string) {
    const existing = yield* ignoreNotFound(send('iam', new GetRoleCommand({ RoleName: name })));
    if (!existing?.Role) return false;
    const inline = yield* send('iam', new ListRolePoliciesCommand({ RoleName: name }));
    for (const p of inline.PolicyNames ?? []) {
      yield* ignoreNotFound(send('iam', new DeleteRolePolicyCommand({ RoleName: name, PolicyName: p })));
    }
    const attached = yield* send('iam', new ListAttachedRolePoliciesCommand({ RoleName: name }));
    for (const p of attached.AttachedPolicies ?? []) {
      yield* ignoreNotFound(
        send('iam', new DetachRolePolicyCommand({ RoleName: name, PolicyArn: p.PolicyArn })),
      );
    }
    yield* ignoreNotFound(send('iam', new DeleteRoleCommand({ RoleName: name })));
    yield* Effect.logInfo('deleted role');
    return true;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `role ${name}` }),
);
