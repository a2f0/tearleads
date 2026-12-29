import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import type {
  CreateOrganizationRequest,
  RegistrationRequest,
} from "@tearleads/validators/request";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  USER_DEVICE_STATE_SUITE,
} from "@tearleads/validators/util";
import type { ApiClient } from "../../src/ApiClient";

const userId = "550e8400-e29b-41d4-a716-446655440001";
const organizationId = "550e8400-e29b-41d4-a716-446655440002";
const adminGroupId = "550e8400-e29b-41d4-a716-446655440003";
const memberGroupId = "550e8400-e29b-41d4-a716-446655440004";
const rootContainerId = "550e8400-e29b-41d4-a716-446655440005";
const initialUpdateId = "550e8400-e29b-41d4-a716-446655440006";

function initialPolicy(
  principalType: "group" | "organization",
  principalId: string,
): RegistrationRequest["initialOrganizationPolicy"] {
  return {
    encryptedPayload: {
      ciphertext: "ciphertext",
    },
    grants: [],
    memberEnvelopes: [
      {
        kemCipherText: "kem-ciphertext",
        memberKeyFingerprint: "member-key-fingerprint",
        userDeviceStateHash: "b".repeat(64),
        userId,
        userKeyEpoch: 1,
        wrappedKey: "wrapped-key",
      },
    ],
    projection: [
      { identityBundleFingerprint: "a".repeat(64), role: "admin", userId },
    ],
    state: {
      encapsulationPublicKey: "public-key",
      externalAuthority: null,
      grantCount: 0,
      grantRoot: "grant-root",
      keyEpoch: 1,
      keyFingerprint: "key-fingerprint",
      memberCount: 1,
      memberEnvelopesRoot: "member-envelopes-root",
      membershipMode: "projection",
      membershipRoot: "membership-root",
      payloadCiphertextHash: "ciphertext-hash",
      prevStateHash: null,
      principalId,
      principalType,
      projectionRoot: "projection-root",
      signature: "signature",
      signedAt: "2026-08-30T12:00:00.000Z",
      signerDeviceId: "root",
      signerUserId: userId,
      signerUserKeyFingerprint: "signing-fingerprint",
      version: 1,
    },
  };
}

function initialDocumentSync(): RegistrationRequest["initialRootMetadataDocument"]["initialSync"] {
  // A seed carries its update alone.
  return {
    outgoingUpdates: [
      {
        dependencyVersionVector: "{}",
        encryptedData: "ciphertext",
        id: initialUpdateId,
        partialEndVersionVector: '{"actor":1}',
        partialStartVersionVector: "{}",
        plaintextHash: "plaintext-hash",
        writeHeader: { updateId: initialUpdateId },
      },
    ],
  };
}

function createInitialUserDeviceStateFixture(
  validSigningPublicKey: string,
  validEncapsulationPublicKey: string,
): RegistrationRequest["initialUserDeviceState"] {
  return {
    keyEnvelopes: [
      {
        deviceId: null,
        kemCipherText: bytesToBase64(new Uint8Array(1568).fill(1)),
        recipientKeyFingerprint: "b".repeat(64),
        recipientKind: "recovery",
        wrappedKey: bytesToBase64(new Uint8Array(48).fill(2)),
      },
    ],
    link: {
      addedDeviceKeys: [
        {
          deviceId: "550e8400-e29b-41d4-a716-446655440010",
          encapsulationPublicKey: validEncapsulationPublicKey,
          signingPublicKey: validSigningPublicKey,
        },
      ],
      state: {
        devices: [
          {
            addedAt: "2026-08-30T12:00:00.000Z",
            deviceId: "550e8400-e29b-41d4-a716-446655440010",
            encapsulationKeyFingerprint: "e".repeat(64),
            encryptedDescriptor: null,
            encryptedLabel: null,
            signingKeyFingerprint: "d".repeat(64),
          },
        ],
        keyEnvelopesHash: "f".repeat(64),
        keyEpoch: 1,
        prevStateHash: null,
        rootRecoveryKeyFingerprint: "b".repeat(64),
        rootSigningKeyFingerprint: "a".repeat(64),
        sealedUserKeyringHash: null,
        signature: bytesToBase64(
          new Uint8Array(ML_DSA87_SIGNATURE_BYTES).fill(3),
        ),
        signedAt: "2026-08-30T12:00:00.000Z",
        signerDeviceId: null,
        signerKeyFingerprint: "a".repeat(64),
        signerKind: "root",
        suite: USER_DEVICE_STATE_SUITE,
        userEncryptionKeyFingerprint: "c".repeat(64),
        userId,
        version: 1,
      },
      userEncryptionPublicKey: validEncapsulationPublicKey,
    },
    sealedUserKeyring: null,
  };
}

function createRootContentKeyBundleFixture() {
  return {
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    linkSetManifestHash: "document-link-set-hash",
    targetHash: "target-hash",
    targets: [
      {
        containerId: rootContainerId,
        containerKeyEpoch: 1,
        containerKeyEpochId: "container-key-epoch-id",
        containerManifestHash: "container-manifest-hash",
        wrappedKey: "A".repeat(64),
        wrappingMetadata: {
          suite:
            "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek",
          kemCipherText: `${"A".repeat(2091)}=`,
        },
      },
    ],
  };
}

function createRootIdentityPopFixture(): RegistrationRequest["rootIdentityPop"] {
  return {
    identityBundleFingerprint: "c".repeat(64),
    identityTrustDomain: "https://api.example.test",
    rootRecoveryKeyFingerprint: "b".repeat(64),
    rootSigningKeyFingerprint: "a".repeat(64),
    signature: bytesToBase64(new Uint8Array(ML_DSA87_SIGNATURE_BYTES).fill(4)),
    signedAt: "2026-08-30T12:00:00.000Z",
    suite: "ml-dsa87-root-identity-pop-v1",
    userId,
    version: 1,
  };
}

export function createRegistrationRequestFixture(): RegistrationRequest {
  const contentKeyBundle = createRootContentKeyBundleFixture();
  const validSigningPublicKey = bytesToBase64(
    Uint8Array.from(
      { length: ML_DSA87_PUBLIC_KEY_BYTES },
      (_, index) => index % 256,
    ),
  );
  const validEncapsulationPublicKey = bytesToBase64(
    Uint8Array.from(
      { length: ML_KEM1024_PUBLIC_KEY_BYTES },
      (_, index) => index % 256,
    ),
  );
  const initialUserDeviceState = createInitialUserDeviceStateFixture(
    validSigningPublicKey,
    validEncapsulationPublicKey,
  );
  const request: Omit<
    RegistrationRequest,
    "initialOrganizationMetadataContainer"
  > = {
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    encapsulationPublicKey: validEncapsulationPublicKey,
    initialUserDeviceState,
    initialAdminGroup: {
      groupId: adminGroupId,
      initialGroupPolicy: initialPolicy("group", adminGroupId),
    },
    initialMemberGroup: {
      groupId: memberGroupId,
      initialGroupPolicy: initialPolicy("group", memberGroupId),
    },
    initialOrganizationPolicy: initialPolicy("organization", organizationId),
    initialRootContainer: {
      body: { eventType: "container.create" },
      event: { eventType: "container.create" },
      expectedManifestHash: "container-manifest-hash",
      keyEpoch: { id: "container-key-epoch-id" },
      keyring: null,
      parentContainerPathRefs: [],
      predecessorBridge: null,
      previousManifestRef: null,
      principalPolicyRefs: [],
      userRecipientKeys: [{ userId }],
      wraps: [{ containerKeyEpochId: "container-key-epoch-id" }],
    },
    initialRootMetadataDocument: {
      body: { eventType: "document.link" },
      contentKeyBundle,
      event: { eventType: "document.link" },
      expectedManifestHash: "document-manifest-hash",
      initialSync: initialDocumentSync(),
      targetContainerPathRefs: [
        {
          containerId: rootContainerId,
          manifestHash: "container-manifest-hash",
        },
      ],
    },
    organizationId,
    rootContainerId,
    rootIdentityPop: createRootIdentityPopFixture(),
    signingPublicKey: bytesToBase64(
      Uint8Array.from(
        { length: ML_DSA87_PUBLIC_KEY_BYTES },
        (_, index) => index % 256,
      ),
    ),
    userId,
  };
  return {
    ...request,
    initialOrganizationMetadataContainer: {
      container: request.initialRootContainer,
      initialMetadataSync: initialDocumentSync(),
      metadataDocument: request.initialRootMetadataDocument,
      systemSlot: `sys_v1_${"A".repeat(43)}`,
    },
  };
}

export function createOrganizationRequestFixture(): CreateOrganizationRequest {
  const {
    acceptedLegalTermsVersion: _acceptedLegalTermsVersion,
    encapsulationPublicKey: _encapsulationPublicKey,
    rootIdentityPop: _rootIdentityPop,
    signingPublicKey: _signingPublicKey,
    ...request
  } = createRegistrationRequestFixture();
  return request;
}

export function registerUserWithFixture(
  client: ApiClient,
  registration: RegistrationRequest,
  overrides?: {
    readonly acceptedLegalTermsVersion?: string;
  },
) {
  const args: Parameters<ApiClient["registerUser"]> = [
    registration.userId,
    registration.organizationId,
    registration.rootContainerId,
    base64ToBytes(registration.signingPublicKey),
    base64ToBytes(registration.encapsulationPublicKey),
    registration.initialAdminGroup,
    registration.initialMemberGroup,
    registration.initialOrganizationPolicy,
    registration.initialRootContainer,
    registration.initialRootMetadataDocument,
    registration.initialRosterProfileContainer,
    registration.initialRosterProfileDocument,
    registration.initialOrganizationMetadataContainer,
    registration.initialOrganizationProfileDocument,
    registration.initialSystemContainers,
    overrides?.acceptedLegalTermsVersion ??
      registration.acceptedLegalTermsVersion,
    registration.initialUserDeviceState,
    registration.rootIdentityPop,
  ];
  return client.registerUser(...args);
}
