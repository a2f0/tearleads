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
  applyCreateGroupFields,
  applyGroupMembershipFields,
  encodeJournalSubmission,
  encodeMemberEnvelopes,
  encodeMemberTarget,
  encodePolicySigners,
  encodePrincipalHeadRef,
  encodePrincipalSigner,
  encodeRetirementPin,
  IDENTITY_PIN_PROVENANCE_MAP,
  type OrgReqInit,
} from "./engineProtoRemoteOrgShared";
import { encodeCallerUnwrapKeys } from "./engineProtoSyncMappers";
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

function applyRewrapFields(
  req: OrgReqInit,
  input: OrgOp<"rewrapPrincipalMemberEnvelopes">,
  secrets: Uint8Array[],
): void {
  req.operation = RemoteOrgWorkflowOperation.REWRAP_PRINCIPAL_MEMBER_ENVELOPES;
  req.currentMemberEnvelopes = encodeMemberEnvelopes(
    input.currentMemberEnvelopes,
  );
  req.expectedEncapsulationPublicKey = input.expectedEncapsulationPublicKey;
  req.memberTargets = input.targets.map(encodeMemberTarget);
  const callerKeys = encodeCallerUnwrapKeys(input.callerKeys, secrets);
  if (callerKeys !== undefined) req.callerKeys = callerKeys;
}

function applyRevokeGrantFields(
  req: OrgReqInit,
  input: OrgOp<"revokeGrant">,
): void {
  req.operation = RemoteOrgWorkflowOperation.REVOKE_GRANT;
  req.containerId = input.containerId;
  req.requestJson = JSON.stringify(input.request);
  const pin = encodeRetirementPin(input.retirementPin);
  if (pin !== undefined) req.retirementPin = pin;
}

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
      req.operation = RemoteOrgWorkflowOperation.CREATE_GROUP;
      applyCreateGroupFields(req, payload, secrets);
      return;
    case "deleteGroup":
      req.operation = RemoteOrgWorkflowOperation.DELETE_GROUP;
      req.journal = encodeJournalSubmission(payload, secrets);
      req.requestJson = JSON.stringify(payload.request);
      return;
    case "addUserToGroup":
      req.operation = RemoteOrgWorkflowOperation.ADD_USER_TO_GROUP;
      applyGroupMembershipFields(req, payload, secrets);
      return;
    case "removeUserFromGroup":
      req.operation = RemoteOrgWorkflowOperation.REMOVE_USER_FROM_GROUP;
      applyGroupMembershipFields(req, payload, secrets);
      return;
    case "revokeGrant":
      applyRevokeGrantFields(req, payload);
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
    case "importVerifiedUser":
      applyImportVerifiedUserFields(req, payload);
      return;
    case "rewrapPrincipalMemberEnvelopes":
      applyRewrapFields(req, payload, secrets);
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
