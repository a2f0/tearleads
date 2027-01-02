import type { createEngineOrgManagerActions } from "@tearleads/client-sdk/engine-workflows";
import { requireEngineClient } from "../../providers/engine/requireEngineClient";

export type OrgManagerEngineActions = ReturnType<
  typeof createEngineOrgManagerActions
>;

const nothingStored = async () => null;
const refuse = async () => requireEngineClient(null) as never;

/**
 * What the org manager can do until the identity has an engine: it finds
 * nothing stored on this device, and everything else is refused.
 */
export const ACTIONS_WITHOUT_ENGINE: OrgManagerEngineActions = {
  abandonPendingPolicyMutation: refuse,
  addUserToGroup: refuse,
  createGroup: refuse,
  deleteGroup: refuse,
  discardUnreadablePolicyMutation: refuse,
  loadDataUsage: refuse,
  loadDeviceDataUsage: nothingStored,
  loadDirectoryAndGroups: refuse,
  loadDirectoryAndGroupsAfterMutation: refuse,
  loadGrants: nothingStored,
  loadGroupContainers: nothingStored,
  loadGroupMembers: nothingStored,
  loadGroupPresentationDetails: refuse,
  loadLocalDataUsage: nothingStored,
  loadLocalDirectoryAndGroups: nothingStored,
  loadLocalPolicyHistory: nothingStored,
  loadPolicyHistory: refuse,
  loadUserDetail: nothingStored,
  readPendingPolicyMutation: nothingStored,
  removeUserFromGroup: refuse,
  retryPendingPolicyMutation: refuse,
  revokeGrant: refuse,
  setRosterTwoFactorRequired: refuse,
  updateProfile: refuse,
  updateRosterEntry: refuse,
};
