import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import {
  decodeCanonicalBase64Bytes,
  encodePolicyJournalScope,
} from "./engineProtoOrgJournalMappers";
import {
  encodeRemoteDeviceActor,
  encodeRemoteSystemContainers,
} from "./engineProtoRemoteAuthShared";
import {
  assertNeverOperation,
  copyOptStringFields,
  encodeRequiredEnum,
  runRemoteWorkflowBuilder,
} from "./engineProtoRemoteMappers";
import {
  encodeGroupCommit,
  encodePolicySigners,
  encodePrincipalHeadRef,
  encodePrincipalSigner,
  IDENTITY_PIN_PROVENANCE_MAP,
  type OrgReqInit,
} from "./engineProtoRemoteOrgShared";
import type { EngineRemoteOrgWorkflowInput } from "./engineRemoteOrgWorkflowTypes";
import { RemoteOrgWorkflowOperation } from "./generated/tearleads/engine/v1/remote_types_pb";

type OrgOp<K extends EngineRemoteOrgWorkflowInput["operation"]> = Extract<
  EngineRemoteOrgWorkflowInput,
  { readonly operation: K }
>;

function applyProfileDocUpdate(
  req: OrgReqInit,
  profileDocumentId: string | null,
): void {
  if (profileDocumentId === null) {
    req.clearProfileDocumentId = true;
  } else {
    req.profileDocumentId = profileDocumentId;
  }
}

function applyCreateOrgFields(
  req: OrgReqInit,
  input: OrgOp<"createOrganization">,
): void {
  req.operation = RemoteOrgWorkflowOperation.CREATE_ORGANIZATION;
  req.userId = input.userId;
  if (input.finalizeReplacement === true && input.nativeSubscriptionRestore) {
    req.finalizeReplacement = true;
    req.nativeSubscriptionRestore = true;
    req.organizationId = input.organizationId;
    return;
  }
  if (input.replacementSignerPublicKeyBase64 != null) {
    req.replacementSignerPublicKey = decodeCanonicalBase64Bytes(
      input.replacementSignerPublicKeyBase64,
      "replacementSignerPublicKeyBase64",
    );
  }
  if (input.finalizeReplacement === true) {
    req.finalizeReplacement = true;
    req.replacesOrganizationId = input.replacesOrganizationId;
    return;
  }
  req.finalizeReplacement = false;
  req.organizationId = input.organizationId;
  req.rootContainerId = input.rootContainerId;
  req.requestBodyJson = JSON.stringify(input.requestBody);
  req.nativeSubscriptionRestore = input.nativeSubscriptionRestore ?? false;
  copyOptStringFields(req, input, ["creationIntent", "replacesOrganizationId"]);
}

function applyFlushRotationFields(
  req: OrgReqInit,
  input: OrgOp<"flushPersonalOrgRotation">,
  secrets: Uint8Array[],
): void {
  req.operation = RemoteOrgWorkflowOperation.FLUSH_PERSONAL_ORG_ROTATION;
  req.organizationId = input.organizationId;
  req.userId = input.userId;
  req.rootSigningPublicKey = decodeCanonicalBase64Bytes(
    input.rootSigningPublicKeyBase64,
    "rootSigningPublicKeyBase64",
  );
  req.rootRecoveryPublicKey = decodeCanonicalBase64Bytes(
    input.rootRecoveryPublicKeyBase64,
    "rootRecoveryPublicKeyBase64",
  );
  req.includeAllMembers = input.includeAllMembers ?? false;
  if (input.actor != null) {
    req.actor = encodeRemoteDeviceActor(input.actor, secrets);
  }
  if (input.currentKeyEpoch != null) {
    req.currentKeyEpoch = toRequiredBigInt(
      input.currentKeyEpoch,
      "currentKeyEpoch",
      true,
    );
  }
}

function applyLeaveOrgFields(
  req: OrgReqInit,
  input: OrgOp<"leaveOrganization">,
  secrets: Uint8Array[],
): void {
  req.operation = RemoteOrgWorkflowOperation.LEAVE_ORGANIZATION;
  req.organizationId = input.organizationId;
  if ("withdraw" in input) {
    req.withdraw = input.withdraw;
  } else if ("leaveRequest" in input) {
    req.leaveRequestJson = JSON.stringify(input.leaveRequest);
  } else {
    req.membersHead = encodePrincipalHeadRef(input.membersHead);
    req.signer = encodePrincipalSigner(input.signer, secrets);
  }
}

function applyPolicyHistoryFields(
  req: OrgReqInit,
  input: OrgOp<"loadPolicyHistory">,
): void {
  req.operation = RemoteOrgWorkflowOperation.LOAD_POLICY_HISTORY;
  req.organizationId = input.organizationId;
  req.principalId = input.principalId;
  req.principalType = input.principalType;
  req.policySigners = encodePolicySigners(input.signers);
  copyOptStringFields(req, input, ["pinnedStateHash", "grant", "stageId"]);
  if (input.knownCurrentState != null) {
    req.knownCurrentStateJson = JSON.stringify(input.knownCurrentState);
  }
  if (input.externalAuthority != null) {
    req.externalAuthorityJson = JSON.stringify(input.externalAuthority);
  }
  if (input.expectedReferences != null) {
    req.expectedReferences = input.expectedReferences.map(
      encodePrincipalHeadRef,
    );
  }
}

function applyPolicyHistoryPageFields(
  req: OrgReqInit,
  input: OrgOp<"loadPolicyHistoryPage">,
): void {
  req.operation = RemoteOrgWorkflowOperation.LOAD_POLICY_HISTORY_PAGE;
  req.organizationId = input.organizationId;
  req.principalId = input.principalId;
  req.principalType = input.principalType;
  req.pinnedStateHash = input.pinnedStateHash;
  req.policySigners = encodePolicySigners(input.signers);
  if (input.authority != null) {
    req.authorityGroupId = input.authority.groupId;
    req.authorityStateHash = input.authority.stateHash;
  }
  if (input.beforeVersion != null) {
    req.beforeVersion = toRequiredBigInt(
      input.beforeVersion,
      "beforeVersion",
      true,
    );
  }
}

function applyImportVerifiedUserFields(
  req: OrgReqInit,
  input: OrgOp<"importVerifiedUser">,
): void {
  req.operation = RemoteOrgWorkflowOperation.IMPORT_VERIFIED_USER;
  req.userId = input.userId;
  req.useCachedPin = input.useCachedPin ?? false;
  req.pinOnly = input.pinOnly ?? false;
  if (input.provenance != null) {
    req.provenance = encodeRequiredEnum(
      input.provenance,
      IDENTITY_PIN_PROVENANCE_MAP,
      "provenance",
    );
  }
  copyOptStringFields(req, input, [
    "expectedSigningKeyFingerprint",
    "expectedEncapsulationKeyFingerprint",
    "expectedBundleFingerprint",
  ]);
}

function applyPendingDeletionsFields(
  req: OrgReqInit,
  input: OrgOp<"listPendingBlobDeletions">,
): void {
  req.operation = RemoteOrgWorkflowOperation.LIST_PENDING_BLOB_DELETIONS;
  req.organizationId = input.organizationId;
  if (input.cursor != null) req.cursor = input.cursor;
  if (input.limit != null) {
    const lim = toOptionalUint32(input.limit, "limit");
    if (lim !== undefined) req.limit = lim;
  }
}

const GROUP_COMMIT_OPERATIONS = {
  addUserToGroup: RemoteOrgWorkflowOperation.ADD_USER_TO_GROUP,
  createGroup: RemoteOrgWorkflowOperation.CREATE_GROUP,
  deleteGroup: RemoteOrgWorkflowOperation.DELETE_GROUP,
  removeUserFromGroup: RemoteOrgWorkflowOperation.REMOVE_USER_FROM_GROUP,
  revokeGrant: RemoteOrgWorkflowOperation.REVOKE_GRANT,
  setGrant: RemoteOrgWorkflowOperation.SET_GRANT,
} as const;

export function buildRemoteOrgWorkflowRequest(
  input: EngineRemoteOrgWorkflowInput,
) {
  return runRemoteWorkflowBuilder<OrgReqInit, EngineRemoteOrgWorkflowInput>(
    input,
    {},
    (req, payload, secrets) => {
      const rest = applyOrgLifecycleAndSync(req, payload, secrets);
      if (rest !== null) applyOrgGroupsAndPolicy(req, rest, secrets);
    },
  );
}

function applyOrgLifecycleAndSync(
  req: OrgReqInit,
  payload: EngineRemoteOrgWorkflowInput,
  secrets: Uint8Array[],
) {
  switch (payload.operation) {
    case "syncReadModel":
      req.operation = RemoteOrgWorkflowOperation.SYNC_READ_MODEL;
      req.organizationId = payload.organizationId;
      req.requesterUserId = payload.requesterUserId;
      return null;
    case "syncDataUsage":
      req.operation = RemoteOrgWorkflowOperation.SYNC_DATA_USAGE;
      req.organizationId = payload.organizationId;
      req.requesterUserId = payload.requesterUserId;
      return null;
    case "listPendingBlobDeletions":
      applyPendingDeletionsFields(req, payload);
      return null;
    case "policyJournalRecover":
      req.operation = RemoteOrgWorkflowOperation.POLICY_JOURNAL_RECOVER;
      req.scope = encodePolicyJournalScope(payload.scope);
      req.signingPublicKey = decodeCanonicalBase64Bytes(
        payload.signingPublicKeyBase64,
        "signingPublicKeyBase64",
      );
      copyOptStringFields(req, payload, ["readModelCursor"]);
      return null;
    case "createOrganization":
      applyCreateOrgFields(req, payload);
      return null;
    case "provisionOrganization":
      req.operation = RemoteOrgWorkflowOperation.PROVISION_ORGANIZATION;
      req.userId = payload.userId;
      req.nativeSubscriptionRestore =
        payload.nativeSubscriptionRestore ?? false;
      req.systemContainers = encodeRemoteSystemContainers(
        payload.systemContainers,
      );
      copyOptStringFields(req, payload, [
        "organizationProfileName",
        "rosterProfileNickname",
        "replacesOrganizationId",
      ]);
      return null;
    case "leaveOrganization":
      applyLeaveOrgFields(req, payload, secrets);
      return null;
    case "listUserOrganizations":
      req.operation = RemoteOrgWorkflowOperation.LIST_USER_ORGANIZATIONS;
      return null;
    case "updateOrganizationMembership":
      req.operation = RemoteOrgWorkflowOperation.UPDATE_ORGANIZATION_MEMBERSHIP;
      req.organizationId = payload.organizationId;
      req.syncPaused = payload.syncPaused;
      return null;
    default:
      return payload;
  }
}

function applyOrgGroupsAndPolicy(
  req: OrgReqInit,
  payload: NonNullable<ReturnType<typeof applyOrgLifecycleAndSync>>,
  secrets: Uint8Array[],
): void {
  switch (payload.operation) {
    case "createGroup":
    case "deleteGroup":
    case "addUserToGroup":
    case "removeUserFromGroup":
    case "setGrant":
    case "revokeGrant":
      req.operation = GROUP_COMMIT_OPERATIONS[payload.operation];
      req.groupCommit = encodeGroupCommit(payload, secrets);
      return;
    case "updateOrgProfile":
      req.operation = RemoteOrgWorkflowOperation.UPDATE_ORG_PROFILE;
      req.organizationId = payload.organizationId;
      applyProfileDocUpdate(req, payload.profileDocumentId);
      return;
    case "updateRosterEntry":
      req.operation = RemoteOrgWorkflowOperation.UPDATE_ROSTER_ENTRY;
      req.organizationId = payload.organizationId;
      req.userId = payload.userId;
      applyProfileDocUpdate(req, payload.profileDocumentId);
      return;
    case "setRosterTwoFactorRequired":
      req.operation = RemoteOrgWorkflowOperation.SET_ROSTER_TWO_FACTOR_REQUIRED;
      req.organizationId = payload.organizationId;
      req.userId = payload.userId;
      req.required = payload.required;
      return;
    case "loadPolicyHistory":
      applyPolicyHistoryFields(req, payload);
      return;
    case "loadPolicyHistoryPage":
      applyPolicyHistoryPageFields(req, payload);
      return;
    case "importVerifiedUser":
      applyImportVerifiedUserFields(req, payload);
      return;
    case "verifyRosterRecipient":
      req.operation = RemoteOrgWorkflowOperation.VERIFY_ROSTER_RECIPIENT;
      req.organizationId = payload.organizationId;
      req.userId = payload.userId;
      req.policySigners = encodePolicySigners(payload.signers);
      copyOptStringFields(req, payload, ["membersGroupId", "membersStateHash"]);
      return;
    case "flushPersonalOrgRotation":
      applyFlushRotationFields(req, payload, secrets);
      return;
    default:
      assertNeverOperation("remoteOrgWorkflow operation", payload);
  }
}
