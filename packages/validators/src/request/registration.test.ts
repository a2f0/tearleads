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
import {
  createDocumentContentKeyBundle,
  createDocumentSyncOutgoingUpdate,
  createPrincipalPolicyRequest,
  DEFAULT_CONTAINER_MANIFEST_REF,
} from "./requestTestFixtures";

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
  const validInitialOrganizationPolicy = createPrincipalPolicyRequest({
    principalId: organizationId,
    principalType: "organization",
    role: "admin",
    signerUserId: userId,
  });
  const createInitialGroup = (groupId: string) => ({
    groupId,
    initialGroupPolicy: createPrincipalPolicyRequest({
      principalId: groupId,
      principalType: "group",
      role: "admin",
      signerUserId: userId,
    }),
  });
  const validInitialAdminGroup = createInitialGroup(adminGroupId);
  const validInitialMemberGroup = createInitialGroup(memberGroupId);
  // A seed carries its update alone; the API rebuilds the sync from the
  // document it seeds.
  const createInitialSync = () => ({
    outgoingUpdates: [createDocumentSyncOutgoingUpdate()],
  });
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
  const validRootIdentityPop = {
    identityBundleFingerprint: "c".repeat(64),
    identityTrustDomain: "https://api.example.test",
    rootRecoveryKeyFingerprint: "b".repeat(64),
    rootSigningKeyFingerprint: "a".repeat(64),
    signature: base64Bytes(ML_DSA87_SIGNATURE_BYTES),
    signedAt: "2026-04-07T00:00:00.000Z",
    suite: "ml-dsa87-root-identity-pop-v1" as const,
    userId,
    version: 1 as const,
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
      rootIdentityPop: validRootIdentityPop,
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
        targetContainerPathRefs: [DEFAULT_CONTAINER_MANIFEST_REF],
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
        initialOrganizationProfileDocument: initialProfileDocument,
        initialRosterProfileDocument: initialProfileDocument,
      }),
    ),
  ).toBe(true);
  expect(
    isRegistrationRequest(
      createValidRequest({
        initialOrganizationMetadataContainer: initialMetadataContainer,
        initialRosterProfileContainer: initialMetadataContainer,
      }),
    ),
  ).toBe(true);
  expect(
    isRegistrationRequest(createValidRequest({ rootIdentityPop: undefined })),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({ rootIdentityPop: validRootIdentityPop }),
    ),
  ).toBe(true);
  expect(
    isRegistrationRequest(
      createValidRequest({
        rootIdentityPop: { ...validRootIdentityPop, suite: "wrong-suite" },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        rootIdentityPop: { ...validRootIdentityPop, signature: "short" },
      }),
    ),
  ).toBe(false);
  expect(
    isRegistrationRequest(
      createValidRequest({
        rootIdentityPop: {
          ...validRootIdentityPop,
          userId: validRequest.userId.toUpperCase(),
        },
      }),
    ),
  ).toBe(false);

  const emptySync = {
    ...initialProfileDocument.initialSync,
    outgoingUpdates: [],
  };
  const syncWithRekeys = {
    ...initialProfileDocument.initialSync,
    containerRekeys: [validRequest.initialRootContainer],
  };
  const invalidRegistrationOverrides: readonly Readonly<
    Record<string, unknown>
  >[] = [
    {
      initialOrganizationProfileDocument: baseDocument,
      initialRosterProfileDocument: baseDocument,
    },
    {
      initialOrganizationProfileDocument: {
        ...initialProfileDocument,
        initialSync: emptySync,
      },
    },
    { initialRootMetadataDocument: baseDocument },
    {
      initialRootMetadataDocument: {
        ...initialProfileDocument,
        initialSync: emptySync,
      },
    },
    {
      initialOrganizationMetadataContainer: {
        container: initialMetadataContainer.container,
        metadataDocument: initialMetadataContainer.metadataDocument,
      },
      initialRosterProfileContainer: {
        container: initialMetadataContainer.container,
        metadataDocument: initialMetadataContainer.metadataDocument,
      },
    },
    {
      initialOrganizationMetadataContainer: {
        ...initialMetadataContainer,
        initialMetadataSync: syncWithRekeys,
      },
    },
    {
      initialRosterProfileDocument: {
        ...initialProfileDocument,
        initialSync: syncWithRekeys,
      },
    },
    { rootContainerId: "not-a-uuid" },
    { organizationId: organizationId.toUpperCase() },
    {
      initialAdminGroup: {
        ...validInitialAdminGroup,
        groupId: adminGroupId.toUpperCase(),
      },
    },
    { signingPublicKey: [], encapsulationPublicKey: [] },
    // The retired number-array encoding is refused, as is a key one byte short.
    {
      signingPublicKey: Array.from(
        { length: ML_DSA87_PUBLIC_KEY_BYTES },
        () => 1,
      ),
    },
    {
      encapsulationPublicKey: base64Bytes(ML_KEM1024_PUBLIC_KEY_BYTES - 1),
    },
  ];
  expect(
    invalidRegistrationOverrides.filter((override) =>
      isRegistrationRequest(createValidRequest(override)),
    ),
  ).toEqual([]);
  const malformedRegistrationRequests: readonly unknown[] = [
    {
      signingPublicKey: VALID_SIGNING_PUBLIC_KEY,
      encapsulationPublicKey: VALID_ENCAPSULATION_PUBLIC_KEY,
    },
    { signingPublicKey: "not-array", encapsulationPublicKey: [1] },
    { signingPublicKey: [1], encapsulationPublicKey: ["a"] },
    { signingPublicKey: [1] },
    { encapsulationPublicKey: [1] },
    {},
    null,
  ];
  expect(
    malformedRegistrationRequests.filter((malformed) =>
      isRegistrationRequest(malformed),
    ),
  ).toEqual([]);
});
