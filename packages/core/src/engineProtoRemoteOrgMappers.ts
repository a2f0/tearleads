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
  copyOptStringFields,
  createRemoteWorkflowBuilder,
  encodeRequiredEnum,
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

function applyOrgUserTarget(
  req: OrgReqInit,
  input: { readonly organizationId: string; readonly requesterUserId: string },
): void {
  req.organizationId = input.organizationId;
  req.requesterUserId = input.requesterUserId;
}

export const buildRemoteOrgWorkflowRequest = createRemoteWorkflowBuilder<
  RemoteOrgWorkflowOperation,
  OrgReqInit,
  EngineRemoteOrgWorkflowInput
>(
  RemoteOrgWorkflowOperation,
  "remoteOrgWorkflow operation",
  (base): OrgReqInit => base,
  {
    addUserToGroup: applyGroupMembershipFields,
    createGroup: applyCreateGroupFields,
    createOrganization(req, input) {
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
      copyOptStringFields(req, input, [
        "creationIntent",
        "replacesOrganizationId",
      ]);
    },
    deleteGroup(req, input, secrets) {
      req.journal = encodeJournalSubmission(input, secrets);
      req.requestJson = JSON.stringify(input.request);
    },
    flushPersonalOrgRotation(req, input, secrets) {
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
    },
    importVerifiedUser(req, input) {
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
    },
    leaveOrganization(req, input, secrets) {
      req.organizationId = input.organizationId;
      if ("withdraw" in input) {
        req.withdraw = input.withdraw;
      } else if ("leaveRequest" in input) {
        req.leaveRequestJson = JSON.stringify(input.leaveRequest);
      } else {
        req.membersHead = encodePrincipalHeadRef(input.membersHead);
        req.signer = encodePrincipalSigner(input.signer, secrets);
      }
    },
    listPendingBlobDeletions(req, input) {
      req.organizationId = input.organizationId;
      if (input.cursor != null) req.cursor = input.cursor;
      if (input.limit != null) {
        const lim = toOptionalUint32(input.limit, "limit");
        if (lim !== undefined) req.limit = lim;
      }
    },
    listUserOrganizations() {},
    loadPolicyHistory(req, input) {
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
    },
    policyJournalRecover(req, input) {
      req.scope = encodePolicyJournalScope(input.scope);
      req.signingPublicKey = decodeCanonicalBase64Bytes(
        input.signingPublicKeyBase64,
        "signingPublicKeyBase64",
      );
      if (input.readModelCursor != null) {
        req.readModelCursor = input.readModelCursor;
      }
    },
    provisionOrganization(req, input) {
      req.userId = input.userId;
      req.systemContainers = encodeRemoteSystemContainers(
        input.systemContainers,
      );
      copyOptStringFields(req, input, [
        "organizationProfileName",
        "rosterProfileNickname",
        "replacesOrganizationId",
      ]);
    },
    removeUserFromGroup: applyGroupMembershipFields,
    revokeGrant(req, input) {
      req.containerId = input.containerId;
      req.requestJson = JSON.stringify(input.request);
      const pin = encodeRetirementPin(input.retirementPin);
      if (pin !== undefined) req.retirementPin = pin;
    },
    rewrapPrincipalMemberEnvelopes(req, input, secrets) {
      req.currentMemberEnvelopes = encodeMemberEnvelopes(
        input.currentMemberEnvelopes,
      );
      req.expectedEncapsulationPublicKey = input.expectedEncapsulationPublicKey;
      req.memberTargets = input.targets.map(encodeMemberTarget);
      const callerKeys = encodeCallerUnwrapKeys(input.callerKeys, secrets);
      if (callerKeys !== undefined) req.callerKeys = callerKeys;
    },
    setRosterTwoFactorRequired(req, input) {
      req.organizationId = input.organizationId;
      req.userId = input.userId;
      req.required = input.required;
    },
    syncDataUsage: applyOrgUserTarget,
    syncReadModel: applyOrgUserTarget,
    updateOrganizationMembership(req, input) {
      req.organizationId = input.organizationId;
      req.syncPaused = input.syncPaused;
    },
    updateOrgProfile(req, input) {
      req.organizationId = input.organizationId;
      applyProfileDocUpdate(req, input.profileDocumentId);
    },
    updateRosterEntry(req, input) {
      req.organizationId = input.organizationId;
      req.userId = input.userId;
      applyProfileDocUpdate(req, input.profileDocumentId);
    },
    verifyRosterRecipient(req, input) {
      req.organizationId = input.organizationId;
      req.userId = input.userId;
      req.policySigners = encodePolicySigners(input.signers);
      copyOptStringFields(req, input, ["membersGroupId", "membersStateHash"]);
    },
  },
);
