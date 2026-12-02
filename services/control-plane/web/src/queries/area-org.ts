/** The reads and writes only the Apps, Orgs, Org, Platform and Deployments pages use, provided at the root with the rest. */
import { Layer } from 'effect';
import { DestroyStage, RollbackStage } from '../features/deployments/commands.ts';
import { CreateOrg, RemoveMember, RemoveOrg, SetMember, UpdateOrg } from '../features/orgs/commands.ts';
import { GetAdminOverview, GetEdgeFloor } from './platform.ts';

export const OrgAreaLive = Layer.mergeAll(
  RollbackStage.layer,
  DestroyStage.layer,
  CreateOrg.layer,
  UpdateOrg.layer,
  RemoveOrg.layer,
  SetMember.layer,
  RemoveMember.layer,
  GetAdminOverview.layer,
  GetEdgeFloor.layer,
);
