export interface EngineRemoteTwoFactorInput {
  readonly code: string;
  readonly method: "totp" | "recovery_code";
  readonly rememberDevice?: boolean;
  readonly singleUseDeviceToken?: boolean;
}

export interface EngineRemoteDeviceDescriptorInput {
  readonly platform: "android" | "cli" | "desktop" | "ios" | "web";
  readonly os?: string;
}

export type EngineRemoteDeviceActorInput =
  | {
      readonly kind: "root";
      /** Names the open root identity held by the active engine (`openIdentity`). */
      readonly rootSigningKeyFingerprint: string;
    }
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

/** Open root identity held in the worker via `EngineIdentityService/OpenIdentity`. */
export interface EngineRemoteOpenRootAuthorInput {
  readonly organizationId: string;
  readonly signerUserId: string;
  readonly signerDeviceId: string;
  readonly rootSigningKeyFingerprint: string;
  readonly useOpenRootIdentity: true;
}

export type EngineRemoteAuthorInput =
  | EngineRemoteContainerMutationAuthorInput
  | EngineRemoteEnrolledAuthorInput
  | EngineRemoteOpenRootAuthorInput;

/** Who signs a change of a folder, and whose access it is about. */
interface EngineRemoteFolderAccessInput {
  readonly author: EngineRemoteAuthorInput;
  readonly containerId: string;
  /** The user. The engine reads the folder and everybody in it itself. */
  readonly subjectId: string;
  readonly nowIso?: string;
  /**
   * Optional high-entropy initiator nonce (16..=256 characters) required to
   * later claim redacted secret outputs via `takeRemoteWorkflowResult`.
   */
  readonly claimToken?: string;
}

export type EngineRemoteContainerMutationInput =
  | (EngineRemoteFolderAccessInput & {
      /**
       * Gives a user access to a folder by name. Answers with the `status` "unvouched" or
       * "refused" if the engine does not know who the user is.
       */
      readonly operation: "share";
      readonly accessLevel: string;
    })
  | (EngineRemoteFolderAccessInput & {
      /** Takes away the access that a user has to a folder by name. */
      readonly operation: "revoke";
    })
  | {
      readonly claimToken?: string;
      /**
       * Reads who can open a folder. Answers with the `status` "read" and what the engine
       * has checked, or "unavailable" if the server does not hand out the folder.
       */
      readonly operation: "readFolderAccess";
      readonly containerId: string;
    }
  | {
      readonly claimToken?: string;
      /**
       * Reads verified document manifest, authorizing paths, keys, and active
       * attachment bindings. Answers with `status` `"read"` or `"unavailable"`.
       */
      readonly operation: "readDocumentAccess";
      readonly documentId: string;
    }
  | {
      readonly claimToken?: string;
      /**
       * Exports and self-verifies a strict-witnessed `.tlproof` v1 provenance
       * bundle for `documentId`.
       */
      readonly operation: "exportDocumentProvenance";
      readonly documentId: string;
      readonly trustManifestJson?: string | undefined;
    }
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

// Types and not interfaces, so that what is inferred from the union below spells them out.

/** The account whose devices an operation lists or changes. */
type EngineRemoteDeviceAccountInput = {
  readonly userId: string;
  readonly rootSigningPublicKeyBase64: string;
  readonly rootRecoveryPublicKeyBase64: string;
};

/** One of the account's devices, and who signs the change to it. */
type EngineRemoteDeviceChangeInput = EngineRemoteDeviceAccountInput & {
  readonly actor: EngineRemoteDeviceActorInput;
  readonly targetDeviceId: string;
};

/** An operation that ends in a session, for which the server may ask for a second factor. */
type EngineRemoteSessionStartInput = {
  readonly claimToken: string;
  readonly twoFactor?: EngineRemoteTwoFactorInput;
  readonly twoFactorDeviceToken?: string;
  readonly installSession?: boolean;
};

/** A folder that a new account or organization starts with. */
export interface EngineRemoteSystemContainerInput {
  readonly slotNamespace: string;
  readonly name: string;
  readonly icon?: string;
}

export type EngineRemoteAuthWorkflowInput = {
  /**
   * Optional high-entropy initiator nonce (16..=256 characters) required to
   * later claim redacted secret outputs via `takeRemoteWorkflowResult`.
   */
  readonly claimToken?: string;
  readonly nowIso?: string;
} & (
  | (EngineRemoteSessionStartInput & {
      readonly operation: "login";
      /** Without it, the engine looks the account up by the root key. */
      readonly userId?: string;
      /**
       * Names the open identity's root signing key. When `useOpenRootIdentity`
       * is true, the engine verifies this matches the open root identity held
       * via `openIdentity` and decides by the stored device whether the root
       * key may be used.
       */
      readonly rootSigningKeyFingerprint?: string;
      /**
       * When true, requires an open root identity matching
       * `rootSigningKeyFingerprint` (failing closed if none is installed).
       */
      readonly useOpenRootIdentity?: boolean;
      /** A person asked to use this install with the account. */
      readonly addDevice?: boolean;
      /** The root key opens a session, and this install does not join the devices. */
      readonly signInOnly?: boolean;
      /** What the list of devices says of this install once it is added. */
      readonly deviceDescriptor?: EngineRemoteDeviceDescriptorInput;
      readonly challengeHex?: string;
    })
  | { readonly operation: "logout" }
  | {
      readonly operation: "startDevicePairing";
      readonly claimToken: string;
      readonly descriptor?: EngineRemoteDeviceDescriptorInput;
      /**
       * The account of this install. If the server still knows its device, the
       * pairing is refused with `device_still_registered`.
       */
      readonly userId?: string;
    }
  | {
      readonly operation: "pollDevicePairingStatus";
      readonly pairingId: string;
    }
  | {
      readonly operation: "cancelDevicePairing";
      readonly pairingId: string;
    }
  | {
      readonly operation: "exportPairingSession";
      readonly claimToken: string;
      readonly pairingId: string;
    }
  | (EngineRemoteSessionStartInput & {
      readonly operation: "finishDevicePairing";
      readonly pairingId: string;
      readonly pairingSessionHandoff?: Readonly<Record<string, unknown>>;
    })
  | {
      readonly operation: "inspectDevicePairing";
      readonly pairingToken: string;
    }
  | (EngineRemoteDeviceAccountInput & {
      readonly operation: "approveDevicePairing";
      readonly pairingId: string;
      readonly actor: EngineRemoteDeviceActorInput;
      readonly label?: string;
    })
  | (EngineRemoteSessionStartInput & {
      readonly operation: "recoverWithSeedPhrase";
      readonly seedPhrase: string;
      readonly label?: string;
      readonly descriptor?: EngineRemoteDeviceDescriptorInput;
      readonly removeOtherDevices?: boolean;
      readonly expectedRootFingerprint?: string;
    })
  | {
      readonly operation: "register";
      /** Names the open root identity held by the active engine (`openIdentity`). */
      readonly rootSigningKeyFingerprint: string;
      readonly acceptedLegalTermsVersion: string;
      readonly userId?: string;
      readonly rootContainerId?: string;
      readonly deviceLabel?: string;
      readonly deviceDescriptor?: EngineRemoteDeviceDescriptorInput;
      readonly organizationProfileName?: string;
      readonly rosterProfileNickname?: string;
      readonly systemContainers?: ReadonlyArray<EngineRemoteSystemContainerInput>;
    }
  | (EngineRemoteDeviceAccountInput & {
      readonly operation: "listDevices";
      /** Names the open root identity (`openIdentity`) when `useOpenRootIdentity` is true. */
      readonly rootSigningKeyFingerprint?: string;
      /** When true, unwraps with the open root identity's recovery secret key. */
      readonly useOpenRootIdentity?: boolean;
      readonly currentDeviceId?: string;
    })
  | (EngineRemoteDeviceChangeInput & {
      readonly operation: "renameDevice";
      readonly newLabel?: string;
    })
  | (EngineRemoteDeviceChangeInput & {
      readonly operation: "updateDeviceDescriptor";
      /** The corrected descriptor, or null to clear it. */
      readonly descriptor: EngineRemoteDeviceDescriptorInput | null;
    })
  | (EngineRemoteDeviceChangeInput & {
      readonly operation: "removeDevice";
      readonly organizationId?: string;
    })
  | { readonly operation: "twoFactorStatus" }
  | {
      readonly operation: "twoFactorSetup";
      readonly claimToken: string;
      readonly rootSigningKeyFingerprint: string;
      readonly rootSigningPublicKeyBase64: string;
    }
  | {
      readonly operation: "twoFactorEnable";
      readonly claimToken: string;
      readonly rootSigningKeyFingerprint: string;
      readonly rootSigningPublicKeyBase64: string;
      readonly setupChallenge: string;
      readonly totpCode: string;
      readonly rememberDevice?: boolean;
    }
  | {
      readonly operation: "twoFactorDisable";
      readonly code: string;
      readonly method: "totp" | "recovery_code";
    }
  | {
      readonly operation: "twoFactorRegenerateRecoveryCodes";
      readonly claimToken: string;
      readonly code: string;
      readonly method: "totp" | "recovery_code";
    }
  | { readonly operation: "listSessions" }
  | {
      readonly operation: "revokeSession";
      readonly sessionId: string;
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
