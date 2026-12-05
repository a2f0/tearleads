import { expect, test } from "bun:test";
import { LEGAL_TERMS_VERSION } from "../legalTerms";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  USER_DEVICE_STATE_SUITE,
} from "../util";
import {
  isCreateOrganizationRequest,
  isOrganizationProvisioningRequest,
  isRegistrationRequest,
  RegistrationRequestSchema,
} from "./index";
import { createDocumentContentKeyBundle } from "./requestTestFixtures";

const base64Bytes = (length: number) =>
  Buffer.from(Array.from({ length }, (_, index) => index % 256)).toString(
    "base64",
  );
const VALID_SIGNING_PUBLIC_KEY = base64Bytes(ML_DSA87_PUBLIC_KEY_BYTES);
const VALID_ENCAPSULATION_PUBLIC_KEY = base64Bytes(ML_KEM1024_PUBLIC_KEY_BYTES);

test("isRegistrationRequest", () => {
  const userId = "550e8400-e29b-41d4-a716-446655440001";
  const organizationId = "550e8400-e29b-41d4-a716-446655440002";
  const adminGroupId = "550e8400-e29b-41d4-a716-446655440003";
  const memberGroupId = "550e8400-e29b-41d4-a716-446655440004";
  const validInitialOrganizationPolicy = {
    state: {
      principalType: "organization" as const,
      principalId: organizationId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: "public-key",
      keyFingerprint: "key-fingerprint",
      membershipMode: "projection" as const,
      membershipRoot: "membership-root",
      memberEnvelopesRoot: "member-envelopes-root",
      projectionRoot: "projection-root",
      grantRoot: "grant-root",
      payloadCiphertextHash: "ciphertext-hash",
      memberCount: 1,
      grantCount: 0,
      externalAuthority: null,
      signedAt: new Date().toISOString(),
      signerDeviceId: "root",
      signerUserId: userId,
      signerUserKeyFingerprint: "signing-fingerprint",
      signature: "signature",
    },
    encryptedPayload: {
      ciphertext: "ciphertext",
    },
    projection: [
      {
        identityBundleFingerprint: "a".repeat(64),
        userId: userId,
        role: "admin" as const,
      },
    ],
    grants: [],
    memberEnvelopes: [
      {
        userId: userId,
        userDeviceStateHash: "b".repeat(64),
        userKeyEpoch: 1,
        memberKeyFingerprint: "member-key-fingerprint",
        kemCipherText: "kem-ciphertext",
        wrappedKey: "wrapped-key",
      },
    ],
  };
  const validInitialAdminGroup = {
    groupId: adminGroupId,

    initialGroupPolicy: {
      state: {
        ...validInitialOrganizationPolicy.state,
        principalType: "group" as const,
        principalId: adminGroupId,
      },
      encryptedPayload: validInitialOrganizationPolicy.encryptedPayload,
      projection: validInitialOrganizationPolicy.projection,
      grants: validInitialOrganizationPolicy.grants,
      memberEnvelopes: validInitialOrganizationPolicy.memberEnvelopes,
    },
  };
  const validInitialMemberGroup = {
    groupId: memberGroupId,

    initialGroupPolicy: {
      state: {
        ...validInitialOrganizationPolicy.state,
        principalType: "group" as const,
        principalId: memberGroupId,
      },
      encryptedPayload: validInitialOrganizationPolicy.encryptedPayload,
      projection: validInitialOrganizationPolicy.projection,
      grants: validInitialOrganizationPolicy.grants,
      memberEnvelopes: validInitialOrganizationPolicy.memberEnvelopes,
    },
  };
  const initialUpdate = {
    id: "550e8400-e29b-41d4-a716-446655440111",
    dependencyVersionVector: "{}",
    encryptedData: "ciphertext",
    partialStartVersionVector: "{}",
    partialEndVersionVector: '{"actor":1}',
    plaintextHash: "plaintext-hash",
    writeHeader: { updateId: "550e8400-e29b-41d4-a716-446655440111" },
  };
  // A seed carries its update alone; the API rebuilds the sync from the
  // document it seeds.
  const createInitialSync = () => ({ outgoingUpdates: [initialUpdate] });
  const validInitialUserDeviceState = {
    link: {
      state: {
        suite: USER_DEVICE_STATE_SUITE as typeof USER_DEVICE_STATE_SUITE,
        userId,
        version: 1,
        prevStateHash: null,
        keyEpoch: 1,
        rootSigningKeyFingerprint: "a".repeat(64),
        rootRecoveryKeyFingerprint: "b".repeat(64),
        userEncryptionKeyFingerprint: "c".repeat(64),
        devices: [
          {
            deviceId: "550e8400-e29b-41d4-a716-446655440010",
            signingKeyFingerprint: "d".repeat(64),
            encapsulationKeyFingerprint: "e".repeat(64),
            addedAt: "2026-04-07T00:00:00.000Z",
            encryptedLabel: null,
            encryptedDescriptor: null,
          },
        ],
        keyEnvelopesHash: "f".repeat(64),
        sealedUserKeyringHash: null,
        signedAt: "2026-04-07T00:00:00.000Z",
        signerKind: "root" as const,
        signerDeviceId: null,
        signerKeyFingerprint: "a".repeat(64),
        signature: base64Bytes(ML_DSA87_SIGNATURE_BYTES),
      },
      addedDeviceKeys: [
        {
          deviceId: "550e8400-e29b-41d4-a716-446655440010",
          signingPublicKey: VALID_SIGNING_PUBLIC_KEY,
          encapsulationPublicKey: VALID_ENCAPSULATION_PUBLIC_KEY,
        },
      ],
      userEncryptionPublicKey: VALID_ENCAPSULATION_PUBLIC_KEY,
    },
    keyEnvelopes: [
      {
        recipientKind: "recovery" as const,
        deviceId: null,
        recipientKeyFingerprint: "b".repeat(64),
        kemCipherText: base64Bytes(1568),
        wrappedKey: base64Bytes(48),
      },
    ],
    sealedUserKeyring: null,
  };
  const createValidRequest = (overrides: Record<string, unknown> = {}) => {
    const request = {
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
      userId,
      organizationId,
      rootContainerId: "550e8400-e29b-41d4-a716-446655440000",
      signingPublicKey: VALID_SIGNING_PUBLIC_KEY,
      encapsulationPublicKey: VALID_ENCAPSULATION_PUBLIC_KEY,
      initialUserDeviceState: validInitialUserDeviceState,
      initialAdminGroup: validInitialAdminGroup,
      initialMemberGroup: validInitialMemberGroup,
      initialOrganizationPolicy: validInitialOrganizationPolicy,
      initialRootContainer: {
        event: { eventType: "container.create" },
        body: { eventType: "container.create" },
        expectedManifestHash: "container-manifest-hash",
        previousManifestRef: null,
        parentContainerPathRefs: [],
        keyEpoch: { id: "container-key-epoch-id" },
        predecessorBridge: null,
        keyring: null,
        principalPolicyRefs: [],
        wraps: [{ containerKeyEpochId: "container-key-epoch-id" }],
        userRecipientKeys: [{ userId }],
      },
      initialRootMetadataDocument: {
        event: { eventType: "document.link" },
        body: { eventType: "document.link" },
        expectedManifestHash: "document-manifest-hash",
        targetContainerPathRefs: [
          {
            containerId: "container-1",
            manifestHash: "container-manifest-hash",
          },
        ],
        contentKeyBundle: createDocumentContentKeyBundle(),
        initialSync: createInitialSync(),
      },
    };
    const { initialSync: _initialSync, ...metadataDocument } =
      request.initialRootMetadataDocument;
    return {
      ...request,
      initialOrganizationMetadataContainer: {
        container: request.initialRootContainer,
        initialMetadataSync: createInitialSync(),
        metadataDocument,
      },
      ...overrides,
    };
  };
  const initialProfileDocument = {
    ...createValidRequest().initialRootMetadataDocument,
    initialSync: createInitialSync(),
  };
  const { initialSync: _initialSync, ...baseDocument } =
    createValidRequest().initialRootMetadataDocument;
  const initialMetadataContainer = {
    container: createValidRequest().initialRootContainer,
    initialMetadataSync: createInitialSync(),
    metadataDocument: baseDocument,
  };

  const validRequest = createValidRequest();
  const validResult = RegistrationRequestSchema.safeParse(validRequest);
  expect(validResult.success).toBe(true);
  expect(validResult.success && validResult.data).toBe(validRequest);
  expect(isRegistrationRequest(validRequest)).toBe(true);
  // Registration names the legal terms revision its user agreed to.
  for (const acceptedLegalTermsVersion of [undefined, "", "2026-10-22T00"]) {
    expect(
      isRegistrationRequest(createValidRequest({ acceptedLegalTermsVersion })),
    ).toBe(false);
  }
  for (const validateRequest of [
    isRegistrationRequest,
    isOrganizationProvisioningRequest,
    isCreateOrganizationRequest,
  ]) {
    expect(validateRequest(validRequest)).toBe(true);
    expect(
      validateRequest(
        createValidRequest({ initialOrganizationMetadataContainer: undefined }),
      ),
    ).toBe(false);
  }
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationProfileDocument: baseDocument,
        initialRosterProfileDocument: baseDocument,
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationProfileDocument: initialProfileDocument,
        initialRosterProfileDocument: initialProfileDocument,
      }),
    ),
  ).toBe(true);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationProfileDocument: {
          ...initialProfileDocument,
          initialSync: {
            ...initialProfileDocument.initialSync,
            outgoingUpdates: [],
          },
        },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialRootMetadataDocument: baseDocument,
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialRootMetadataDocument: {
          ...initialProfileDocument,
          initialSync: {
            ...initialProfileDocument.initialSync,
            outgoingUpdates: [],
          },
        },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationMetadataContainer: initialMetadataContainer,
        initialRosterProfileContainer: initialMetadataContainer,
      }),
    ),
  ).toBe(true);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationMetadataContainer: {
          container: initialMetadataContainer.container,
          metadataDocument: initialMetadataContainer.metadataDocument,
        },
        initialRosterProfileContainer: {
          container: initialMetadataContainer.container,
          metadataDocument: initialMetadataContainer.metadataDocument,
        },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationMetadataContainer: {
          ...initialMetadataContainer,
          initialMetadataSync: {
            ...initialMetadataContainer.initialMetadataSync,
            containerRekeys: [createValidRequest().initialRootContainer],
          },
        },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialRosterProfileDocument: {
          ...initialProfileDocument,
          initialSync: {
            ...initialProfileDocument.initialSync,
            containerRekeys: [createValidRequest().initialRootContainer],
          },
        },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({ rootContainerId: "not-a-uuid" }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({ organizationId: organizationId.toUpperCase() }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialAdminGroup: {
          ...validInitialAdminGroup,
          groupId: adminGroupId.toUpperCase(),
        },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({ signingPublicKey: [], encapsulationPublicKey: [] }),
    ),
  ).toBe(false);
  // The retired number-array encoding is refused, as is a key one byte short.
  expect(
    isRegistrationRequest(
      createValidRequest({
        signingPublicKey: Array.from(
          { length: ML_DSA87_PUBLIC_KEY_BYTES },
          () => 1,
        ),
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        encapsulationPublicKey: base64Bytes(ML_KEM1024_PUBLIC_KEY_BYTES - 1),
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest({
      signingPublicKey: VALID_SIGNING_PUBLIC_KEY,
      encapsulationPublicKey: VALID_ENCAPSULATION_PUBLIC_KEY,
    }),
  ).toBe(false);
  expect(
    isRegistrationRequest({
      signingPublicKey: "not-array",
      encapsulationPublicKey: [1],
    }),
  ).toBe(false);
  expect(
    isRegistrationRequest({
      signingPublicKey: [1],
      encapsulationPublicKey: ["a"],
    }),
  ).toBe(false);
  expect(isRegistrationRequest({ signingPublicKey: [1] })).toBe(false);
  expect(isRegistrationRequest({ encapsulationPublicKey: [1] })).toBe(false);
  expect(isRegistrationRequest({})).toBe(false);
  expect(isRegistrationRequest(null)).toBe(false);
});
