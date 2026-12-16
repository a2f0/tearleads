import type {
  EngineRemoteContainerMutationBaseInput,
  EngineRemoteDeviceActorInput,
} from "./engineRemoteWorkflowTypes";
import type { EnginePolicyJournalScope } from "./engineWorkflowTypes";

export interface EngineRemoteGroupCommitRematInput
  extends Omit<
    EngineRemoteContainerMutationBaseInput,
    "claimToken" | "nowIso"
  > {
  readonly groupGrants?: ReadonlyArray<EngineRemotePrincipalGrantEntryInput>;
  readonly groupKeyRotated?: boolean;
  readonly revokedContainerId?: string | null;
  readonly memberGroupId?: string | null;
  readonly memberGrants?: ReadonlyArray<EngineRemotePrincipalGrantEntryInput>;
  readonly memberKeyRotated?: boolean;
  readonly preCommitGroupPolicy?:
    | NonNullable<
        EngineRemoteContainerMutationBaseInput["groupPolicies"]
      >[number]
    | null;
  readonly retirementPin?: {
    readonly organizationId: string;
    readonly principalId: string;
    readonly policyStateHash: string;
  } | null;
}

export interface EngineRemotePrincipalSignerInput {
  readonly userId: string;
  readonly deviceId: string;
  readonly signingPublicKeyBase64: string;
  readonly signingSecretKeyBase64: string;
}

export interface EngineRemotePrincipalHeadRefInput {
  readonly principalId: string;
  readonly version: number;
  readonly keyEpoch: number;
  readonly stateHash: string;
  readonly keyFingerprint: string;
}

export interface EngineRemotePrincipalProjectionEntryInput {
  readonly userId: string;
  readonly role: string;
  readonly identityBundleFingerprint: string;
}

export interface EngineRemoteMemberEncryptionTargetInput {
  readonly userId: string;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
  readonly publicKeyBase64: string;
}

export interface EngineRemotePrincipalGrantEntryInput {
  readonly containerId: string;
  readonly accessLevel: string;
}

export interface EngineRemotePrincipalMemberEnvelopeInput {
  readonly userId: string;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
  readonly memberKeyFingerprint: string;
  readonly kemCipherText: string;
  readonly wrappedKey: string;
}

export interface EngineRemoteCurrentPrincipalSnapshotInput {
  readonly head: EngineRemotePrincipalHeadRefInput;
  readonly encapsulationPublicKey: string;
  readonly payloadCiphertext: string;
  readonly projection: ReadonlyArray<EngineRemotePrincipalProjectionEntryInput>;
  readonly grants: ReadonlyArray<EngineRemotePrincipalGrantEntryInput>;
  readonly memberEnvelopes: ReadonlyArray<EngineRemotePrincipalMemberEnvelopeInput>;
}

export interface EngineRemoteJournalSubmissionInput {
  readonly scope: EnginePolicyJournalScope;
  readonly signingPublicKeyBase64: string;
  readonly signingSecretKeyBase64: string;
  readonly readModelCursor?: string;
  readonly groupId: string;
}

export interface EngineRemotePolicyHistorySignerInput {
  readonly userId: string;
  readonly signingPublicKeyBase64?: string;
  readonly publicKeyBase64?: string;
  readonly signingKeyFingerprint?: string;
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
      readonly operation: "billing";
      readonly organizationId: string;
      readonly action: "createStripeCheckout";
      readonly claimToken: string;
      readonly priceId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "billing";
      readonly organizationId: string;
      readonly action:
        | "getStatus"
        | "getHistory"
        | "getManagementUrl"
        | "checkNativeEligibility"
        | "startTrial"
        | "claimNativeSubscription"
        | "getStripeOptions"
        | "createStripeCheckoutSession"
        | "cancelStripeSubscription"
        | "changeStripePlan";
      readonly store?: "app_store" | "play_store" | "test_store";
      readonly priceId?: string;
      readonly returnUrl?: string;
      readonly currentSeatCount?: number;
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
      readonly userId: string;
      readonly replacesOrganizationId: string;
      readonly replacementSignerPublicKeyBase64?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "provisionOrganization";
      readonly userId: string;
      readonly organizationProfileName?: string;
      readonly rosterProfileNickname?: string;
      readonly replacesOrganizationId?: string;
      readonly systemContainers?: ReadonlyArray<{
        readonly slotNamespace: string;
        readonly name: string;
        readonly icon?: string;
      }>;
      readonly nowIso?: string;
    }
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
      readonly operation: "listUserOrganizations";
      readonly nowIso?: string;
    }
  | {
      readonly operation: "updateOrganizationMembership";
      readonly organizationId: string;
      readonly syncPaused: boolean;
      readonly nowIso?: string;
    }
  | (EngineRemoteJournalSubmissionInput & {
      readonly operation: "createGroup";
      readonly request?: Readonly<Record<string, unknown>>;
      readonly name?: string;
      readonly payloadCiphertext?: string;
      readonly initialProjection?: ReadonlyArray<EngineRemotePrincipalProjectionEntryInput>;
      readonly initialMemberTargets?: ReadonlyArray<EngineRemoteMemberEncryptionTargetInput>;
      readonly initialGrants?: ReadonlyArray<EngineRemotePrincipalGrantEntryInput>;
      readonly externalAuthority?: EngineRemotePrincipalHeadRefInput | null;
      readonly signer?: EngineRemotePrincipalSignerInput;
      readonly organizationPolicy?: Readonly<Record<string, unknown>>;
      readonly nowIso?: string;
    })
  | (EngineRemoteJournalSubmissionInput & {
      readonly operation: "deleteGroup";
      readonly request: Readonly<Record<string, unknown>>;
      readonly nowIso?: string;
    })
  | (EngineRemoteJournalSubmissionInput & {
      readonly operation: "addUserToGroup";
      readonly request?: Readonly<Record<string, unknown>>;
      readonly current?: EngineRemoteCurrentPrincipalSnapshotInput;
      readonly targetMember?: EngineRemotePrincipalProjectionEntryInput;
      readonly targetEncryption?: EngineRemoteMemberEncryptionTargetInput;
      readonly currentMemberTargets?: ReadonlyArray<EngineRemoteMemberEncryptionTargetInput>;
      readonly signerEncryptionSecretKeyBase64?: string | null;
      readonly externalAuthority?: EngineRemotePrincipalHeadRefInput | null;
      readonly containerMutations?: ReadonlyArray<
        Readonly<Record<string, unknown>>
      >;
      readonly signer?: EngineRemotePrincipalSignerInput;
      readonly organizationPolicy?: Readonly<Record<string, unknown>>;
      readonly rematerialize?: EngineRemoteGroupCommitRematInput;
      readonly nowIso?: string;
    })
  | (EngineRemoteJournalSubmissionInput & {
      readonly operation: "removeUserFromGroup";
      readonly request?: Readonly<Record<string, unknown>>;
      readonly current?: EngineRemoteCurrentPrincipalSnapshotInput;
      readonly removedUserId?: string;
      readonly remainingMemberTargets?: ReadonlyArray<EngineRemoteMemberEncryptionTargetInput>;
      readonly externalAuthority?: EngineRemotePrincipalHeadRefInput | null;
      readonly containerMutations?: ReadonlyArray<
        Readonly<Record<string, unknown>>
      >;
      readonly signer?: EngineRemotePrincipalSignerInput;
      readonly organizationPolicy?: Readonly<Record<string, unknown>>;
      readonly rematerialize?: EngineRemoteGroupCommitRematInput;
      readonly nowIso?: string;
    })
  | {
      readonly operation: "revokeGrant";
      readonly containerId: string;
      readonly request: Readonly<Record<string, unknown>>;
      readonly retirementPin?: {
        readonly organizationId: string;
        readonly principalId: string;
        readonly policyStateHash: string;
      } | null;
      readonly nowIso?: string;
    }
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
      readonly externalAuthority?: Readonly<Record<string, unknown>>;
      readonly expectedReferences?: ReadonlyArray<EngineRemotePrincipalHeadRefInput>;
      readonly stageId?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "importVerifiedUser";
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
      readonly operation: "rewrapPrincipalMemberEnvelopes";
      readonly currentMemberEnvelopes: ReadonlyArray<EngineRemotePrincipalMemberEnvelopeInput>;
      readonly expectedEncapsulationPublicKey: string;
      readonly targets: ReadonlyArray<EngineRemoteMemberEncryptionTargetInput>;
      readonly callerKeys?: EngineRemoteContainerMutationBaseInput["callerKeys"];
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
