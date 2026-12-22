import type {
  EngineRemoteContainerMutationBaseInput,
  EngineRemoteDeviceActorInput,
} from "./engineRemoteWorkflowTypes";
import type { EnginePolicyJournalScope } from "./engineWorkflowTypes";

/** Who authors a group commit, with what keys, and which policies it builds on. */
export interface EngineRemoteGroupCommitBaseInput
  extends Pick<
    EngineRemoteContainerMutationBaseInput,
    "author" | "callerKeys" | "nowIso" | "signerPublicKeys" | "userTargets"
  > {
  readonly scope: EnginePolicyJournalScope;
  readonly groupId: string;
  readonly readModelCursor?: string;
  /** The organization policy to build on, as `loadPolicyHistory` verified it. */
  readonly organizationStateHash: string;
}

/** The one thing a group commit changes. */
export type EngineRemoteGroupCommitChange =
  | {
      readonly operation: "createGroup";
      /** Sealed by the engine: the server never sees it. */
      readonly name: string;
      /** The organization's metadata container, whose key seals the name. */
      readonly metadataProjection: Readonly<Record<string, unknown>>;
    }
  | { readonly operation: "deleteGroup" }
  | {
      readonly operation: "addUserToGroup";
      readonly userId: string;
      readonly identityBundleFingerprint: string;
    }
  | { readonly operation: "removeUserFromGroup"; readonly userId: string }
  | {
      readonly operation: "setGrant";
      readonly containerId: string;
      readonly accessLevel: string;
    }
  | { readonly operation: "revokeGrant"; readonly containerId: string };

export interface EngineRemotePrincipalSignerInput {
  readonly userId: string;
  readonly deviceId: string;
  readonly signingPublicKeyBase64: string;
  readonly signingSecretKeyBase64: string;
}

export interface EngineRemotePrincipalHeadRefInput {
  readonly principalType?: string;
  readonly principalId: string;
  readonly version: number;
  readonly keyEpoch: number;
  readonly stateHash: string;
  readonly keyFingerprint: string;
}

export interface EngineRemotePolicyHistorySignerInput {
  readonly userId: string;
  readonly signingPublicKeyBase64?: string;
  readonly publicKeyBase64?: string;
  readonly signingKeyFingerprint?: string;
}

interface EngineRemoteProvisionOrganizationBase {
  readonly operation: "provisionOrganization";
  readonly userId: string;
  readonly organizationProfileName?: string;
  readonly rosterProfileNickname?: string;
  readonly systemContainers?: ReadonlyArray<{
    readonly slotNamespace: string;
    readonly name: string;
    readonly icon?: string;
  }>;
  readonly nowIso?: string;
}

export type EngineRemoteOrgWorkflowInput = {
  readonly claimToken?: string;
} & (
  | {
      readonly operation: "syncReadModel" | "syncDataUsage";
      readonly organizationId: string;
      readonly requesterUserId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "listPendingBlobDeletions";
      readonly organizationId: string;
      readonly cursor?: string;
      readonly limit?: number;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "policyJournalRecover";
      readonly scope: EnginePolicyJournalScope;
      readonly signingPublicKeyBase64: string;
      readonly readModelCursor?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "createOrganization";
      readonly finalizeReplacement?: false;
      readonly userId: string;
      readonly organizationId: string;
      readonly rootContainerId: string;
      readonly requestBody: Readonly<Record<string, unknown>>;
      readonly creationIntent?: string;
      readonly replacesOrganizationId?: string;
      readonly nativeSubscriptionRestore?: boolean;
      readonly replacementSignerPublicKeyBase64?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "createOrganization";
      readonly finalizeReplacement: true;
      readonly nativeSubscriptionRestore?: false;
      readonly userId: string;
      readonly replacesOrganizationId: string;
      readonly replacementSignerPublicKeyBase64?: string;
      readonly nowIso?: string;
    }
  | {
      /** Forgets the kept attempt of a store restore. Sends nothing. */
      readonly operation: "createOrganization";
      readonly finalizeReplacement: true;
      readonly nativeSubscriptionRestore: true;
      readonly replacesOrganizationId?: never;
      readonly userId: string;
      readonly organizationId: string;
      readonly nowIso?: string;
    }
  | (EngineRemoteProvisionOrganizationBase & {
      readonly replacesOrganizationId?: string;
      readonly nativeSubscriptionRestore?: false;
    })
  | (EngineRemoteProvisionOrganizationBase & {
      readonly replacesOrganizationId?: never;
      /** Keeps the attempt, so that a later try continues with the same organization. */
      readonly nativeSubscriptionRestore: true;
    })
  | {
      readonly operation: "leaveOrganization";
      readonly organizationId: string;
      readonly withdraw: true;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "leaveOrganization";
      readonly organizationId: string;
      readonly leaveRequest: Readonly<Record<string, unknown>>;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "leaveOrganization";
      readonly organizationId: string;
      readonly membersHead: EngineRemotePrincipalHeadRefInput;
      readonly signer: EngineRemotePrincipalSignerInput;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "leaveOrganization";
      readonly organizationId: string;
      readonly membersHead: EngineRemotePrincipalHeadRefInput;
      /** The engine signs with the key of the user's enrolled device. */
      readonly actor: { readonly kind: "enrolledDevice" };
      readonly userId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "listUserOrganizations";
      readonly nowIso?: string;
    }
  | {
      readonly operation: "updateOrganizationMembership";
      readonly organizationId: string;
      readonly syncPaused: boolean;
      readonly nowIso?: string;
    }
  | (EngineRemoteGroupCommitBaseInput & EngineRemoteGroupCommitChange)
  | {
      readonly operation: "updateOrgProfile";
      readonly organizationId: string;
      readonly profileDocumentId: string | null;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "updateRosterEntry";
      readonly organizationId: string;
      readonly userId: string;
      readonly profileDocumentId: string | null;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "setRosterTwoFactorRequired";
      readonly organizationId: string;
      readonly userId: string;
      readonly required: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "loadPolicyHistory";
      readonly organizationId: string;
      readonly principalType: string;
      readonly principalId: string;
      readonly pinnedStateHash?: string;
      readonly grant?: string;
      readonly knownCurrentState?: Readonly<Record<string, unknown>>;
      readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
      readonly stageId?: string;
      readonly nowIso?: string;
    }
  | {
      /** One page of a verified history, described for display. */
      readonly operation: "loadPolicyHistoryPage";
      readonly organizationId: string;
      readonly principalType: "group" | "organization";
      readonly principalId: string;
      /** The head the page belongs to. */
      readonly pinnedStateHash: string;
      readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
      /** The version after the newest one wanted; the newest page if omitted. */
      readonly beforeVersion?: number;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "importVerifiedUser";
      /**
       * Whose signed policies have to name an `observed` identity before it is
       * pinned. The answer is `found: false` if they name none.
       */
      readonly organizationId?: string;
      readonly userId: string;
      readonly provenance?: "observed" | "link" | "self";
      readonly expectedSigningKeyFingerprint?: string;
      readonly expectedEncapsulationKeyFingerprint?: string;
      readonly expectedBundleFingerprint?: string;
      readonly useCachedPin?: boolean;
      readonly pinOnly?: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "verifyRosterRecipient";
      readonly organizationId: string;
      readonly userId: string;
      readonly membersGroupId?: string;
      readonly membersStateHash?: string;
      readonly signers?: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "flushPersonalOrgRotation";
      readonly organizationId: string;
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly actor?: EngineRemoteDeviceActorInput;
      readonly currentKeyEpoch?: number;
      readonly includeAllMembers?: boolean;
      readonly nowIso?: string;
    }
);
