export interface EngineRemoteTwoFactorInput {
  readonly code: string;
  readonly method: "totp" | "recovery_code";
  readonly rememberDevice?: boolean;
  readonly singleUseDeviceToken?: boolean;
}

export interface EngineRemoteRootKeysInput {
  readonly signingPublicKeyBase64: string;
  readonly signingSecretKeyBase64: string;
  readonly recoveryPublicKeyBase64: string;
  readonly recoverySecretKeyBase64: string;
}

export interface EngineRemoteDeviceDescriptorInput {
  readonly platform: "android" | "cli" | "desktop" | "ios" | "web";
  readonly os?: string;
}

export type EngineRemoteDeviceActorInput =
  | ({ readonly kind: "root" } & EngineRemoteRootKeysInput)
  | {
      readonly kind: "device";
      readonly deviceId: string;
      readonly signingSecretKeyBase64: string;
      readonly encapsulationSecretKeyBase64: string;
    }
  | { readonly kind: "enrolledDevice" };

export interface EngineRemoteContainerMutationAuthorInput {
  readonly organizationId: string;
  readonly signerUserId: string;
  readonly signerDeviceId: string;
  readonly signerPublicKeyBase64: string;
  readonly signerSecretKeyBase64: string;
}

/** This install's enrolled device, whose key only the engine holds. */
export interface EngineRemoteEnrolledAuthorInput {
  readonly organizationId: string;
  readonly signerUserId: string;
  /** The device that is meant. The engine refuses if it is another one. */
  readonly signerDeviceId?: string;
  readonly useEnrolledDeviceSigner: true;
}

export interface EngineRemoteContainerMutationBaseInput {
  readonly author:
    | EngineRemoteContainerMutationAuthorInput
    | EngineRemoteEnrolledAuthorInput;
  readonly callerKeys?: {
    readonly userSecretKeysByFingerprint?: Readonly<Record<string, string>>;
    readonly groupSecretKeysByEpochId?: Readonly<Record<string, string>>;
  };
  readonly userTargets?: ReadonlyArray<{
    readonly userId: string;
    readonly userDeviceStateHash: string;
    readonly userKeyEpoch: number;
    readonly publicKeyBase64: string;
    readonly keyFingerprint: string;
  }>;
  readonly groupPolicies?: ReadonlyArray<{
    readonly principalId: string;
    readonly version: number;
    readonly keyEpoch: number;
    readonly stateHash: string;
    readonly keyFingerprint: string;
    readonly encapsulationPublicKeyBase64: string;
    readonly memberUserIds: ReadonlyArray<string>;
    readonly historicalHeads?: ReadonlyArray<{
      readonly version: number;
      readonly keyEpoch: number;
      readonly stateHash: string;
      readonly keyFingerprint: string;
      readonly memberUserIds: ReadonlyArray<string>;
    }>;
  }>;
  readonly signerPublicKeys?: ReadonlyArray<{
    readonly userId: string;
    readonly deviceId: string;
    readonly keyFingerprint: string;
    readonly publicKeyBase64: string;
  }>;
  readonly knownKeks?: Readonly<Record<string, string>>;
  readonly nowIso?: string;
  /**
   * Optional high-entropy initiator nonce (16..=256 characters) required to
   * later claim redacted secret outputs via `takeRemoteWorkflowResult`.
   */
  readonly claimToken?: string;
}

export type EngineRemoteContainerMutationInput =
  | (EngineRemoteContainerMutationBaseInput &
      (
        | {
            readonly operation: "create";
            readonly claimToken: string;
            readonly parentProjection: Readonly<Record<string, unknown>>;
            readonly containerId?: string;
            readonly metadataDocumentId?: string;
            readonly systemSlot?: string;
            readonly initialGroupGrants?: ReadonlyArray<{
              readonly principalId: string;
              readonly accessLevel: string;
            }>;
          }
        | {
            readonly operation: "share";
            readonly containerId: string;
            readonly projection: Readonly<Record<string, unknown>>;
            readonly recipient:
              | {
                  readonly kind: "user";
                  readonly userId: string;
                  readonly accessLevel: string;
                }
              | {
                  readonly kind: "group";
                  readonly principalId: string;
                  readonly accessLevel: string;
                };
            readonly readModelCursor?: string;
          }
        | {
            readonly operation: "move";
            readonly claimToken: string;
            readonly sourceProjection?: Readonly<Record<string, unknown>>;
            readonly destProjection?: Readonly<Record<string, unknown>>;
            readonly containerId?: string;
            readonly destinationParentId?: string;
            readonly adoptAppliedMove?: boolean;
          }
        | {
            readonly operation: "rekey";
            readonly claimToken: string;
            readonly projection: Readonly<Record<string, unknown>>;
            readonly keyringEntriesOverride?: ReadonlyArray<{
              readonly containerKeyEpochId: string;
              readonly keyMaterialBase64: string;
            }>;
          }
        | {
            readonly operation: "revoke";
            readonly claimToken: string;
            readonly projection: Readonly<Record<string, unknown>>;
            readonly subjectType: string;
            readonly subjectId: string;
          }
      ))
  | {
      readonly claimToken?: string;
      readonly operation: "verifyDocumentHistory";
      readonly localId: string;
      readonly documentId: string;
      readonly appKind?: string | undefined;
    }
  | {
      readonly claimToken?: string;
      readonly operation: "recoverDetachedAttachments";
      readonly localId: string;
      readonly documentId: string;
      readonly attachments: ReadonlyArray<{
        readonly slotId: string;
        readonly name: string;
        readonly mimeType?: string | null | undefined;
        readonly byteLength: number;
        readonly contentSha256: string;
      }>;
    };

export type EngineRemoteAuthWorkflowInput = {
  /**
   * Optional high-entropy initiator nonce (16..=256 characters) required to
   * later claim redacted secret outputs via `takeRemoteWorkflowResult`.
   */
  readonly claimToken?: string;
} & (
  | {
      readonly operation: "login";
      readonly claimToken: string;
      readonly useEnrolledDeviceKey: true;
      readonly userId?: string;
      readonly rootSigningKeyFingerprint?: string;
      readonly challengeHex?: string;
      readonly twoFactor?: EngineRemoteTwoFactorInput;
      readonly twoFactorDeviceToken?: string;
      readonly installSession?: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "login";
      readonly claimToken: string;
      readonly useEnrolledDeviceKey?: false;
      readonly userId?: string;
      readonly signingPublicKeyBase64: string;
      readonly signingSecretKeyBase64: string;
      readonly challengeHex?: string;
      readonly twoFactor?: EngineRemoteTwoFactorInput;
      readonly twoFactorDeviceToken?: string;
      readonly installSession?: boolean;
      readonly nowIso?: string;
    }
  | { readonly operation: "logout"; readonly nowIso?: string }
  | {
      readonly operation: "startDevicePairing";
      readonly claimToken: string;
      readonly descriptor?: EngineRemoteDeviceDescriptorInput;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "pollDevicePairingStatus";
      readonly pairingId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "cancelDevicePairing";
      readonly pairingId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "exportPairingSession";
      readonly claimToken: string;
      readonly pairingId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "finishDevicePairing";
      readonly claimToken: string;
      readonly pairingId: string;
      readonly pairingSessionHandoff?: Readonly<Record<string, unknown>>;
      readonly twoFactor?: EngineRemoteTwoFactorInput;
      readonly twoFactorDeviceToken?: string;
      readonly installSession?: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "inspectDevicePairing";
      readonly pairingToken: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "approveDevicePairing";
      readonly pairingId: string;
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly actor:
        | EngineRemoteDeviceActorInput
        | { readonly kind: "enrolledDevice" };
      readonly label?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "recoverWithSeedPhrase";
      readonly claimToken: string;
      readonly seedPhrase: string;
      readonly label?: string;
      readonly descriptor?: EngineRemoteDeviceDescriptorInput;
      readonly removeOtherDevices?: boolean;
      readonly twoFactor?: EngineRemoteTwoFactorInput;
      readonly twoFactorDeviceToken?: string;
      readonly expectedRootFingerprint?: string;
      readonly installSession?: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "register";
      readonly rootKeys: EngineRemoteRootKeysInput;
      readonly acceptedLegalTermsVersion: string;
      readonly userId?: string;
      readonly rootContainerId?: string;
      readonly deviceLabel?: string;
      readonly deviceDescriptor?: EngineRemoteDeviceDescriptorInput;
      readonly organizationProfileName?: string;
      readonly rosterProfileNickname?: string;
      readonly systemContainers?: ReadonlyArray<{
        readonly slotNamespace: string;
        readonly name: string;
        readonly icon?: string;
      }>;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "deviceStateRead";
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly selfPinRoot?: boolean;
      readonly useCachedEnrollment?: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "enrollDevice";
      readonly userId: string;
      readonly rootKeys: EngineRemoteRootKeysInput;
      readonly label?: string;
      readonly descriptor?: EngineRemoteDeviceDescriptorInput;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "listDevices";
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly unwrapSecretKeyBase64?: string;
      readonly currentDeviceId?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "renameDevice";
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly actor: EngineRemoteDeviceActorInput;
      readonly targetDeviceId: string;
      readonly newLabel?: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "updateDeviceDescriptor";
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly actor: EngineRemoteDeviceActorInput;
      readonly targetDeviceId: string;
      /** The corrected descriptor, or null to clear it. */
      readonly descriptor: EngineRemoteDeviceDescriptorInput | null;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "removeDevice";
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly actor: EngineRemoteDeviceActorInput;
      readonly targetDeviceId: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "rotateDeviceKeyEpoch";
      readonly userId: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootRecoveryPublicKeyBase64: string;
      readonly actor: EngineRemoteDeviceActorInput;
      readonly nowIso?: string;
    }
  | { readonly operation: "twoFactorStatus"; readonly nowIso?: string }
  | {
      readonly operation: "twoFactorSetup";
      readonly claimToken: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootSigningSecretKeyBase64: string;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "twoFactorEnable";
      readonly claimToken: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly rootSigningSecretKeyBase64: string;
      readonly setupChallenge: string;
      readonly totpCode: string;
      readonly rememberDevice?: boolean;
      readonly nowIso?: string;
    }
  | {
      readonly operation: "twoFactorDisable";
      readonly code: string;
      readonly method: "totp" | "recovery_code";
      readonly nowIso?: string;
    }
  | {
      readonly operation: "twoFactorRegenerateRecoveryCodes";
      readonly claimToken: string;
      readonly code: string;
      readonly method: "totp" | "recovery_code";
      readonly nowIso?: string;
    }
  | { readonly operation: "listSessions"; readonly nowIso?: string }
  | {
      readonly operation: "revokeSession";
      readonly sessionId: string;
      readonly nowIso?: string;
    }
);

export interface EngineRemoteRootAdminInput {
  readonly claimToken?: string;
  /**
   * Client-side fail-closed guard matching `RootAdminContext` so non-root
   * sessions fail locally without emitting `/root/*` traffic. The API server
   * enforces the authoritative root authorization check.
   */
  readonly isRoot: boolean;
  readonly operation:
    | "listIdentities"
    | "getIdentity"
    | "listIdentityOrganizations"
    | "listOrganizations"
    | "getOrganization"
    | "listOrganizationIdentities"
    | "getOrganizationDataUsage"
    | "listDataUsageReport"
    | "listPendingBlobDeletions"
    | "getOpsHealthReport"
    | "listJobs"
    | "listJobRuns"
    | "getJobRun"
    | "listAuditEvents"
    | "suspendIdentity"
    | "liftIdentitySuspension";
  readonly userId?: string;
  readonly organizationId?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly search?: string;
  readonly fingerprint?: string;
  readonly rootOnly?: boolean;
  readonly jobId?: string;
  readonly runId?: string;
  readonly status?: "running" | "succeeded" | "failed";
  readonly subjectId?: string;
  readonly nowIso?: string;
}
