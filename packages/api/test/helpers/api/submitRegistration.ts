import {
  authorUserDeviceState,
  buildPrincipalStateSigningInput,
  computePrincipalStateHash,
  computeUserIdentityBundleFingerprint,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateKemSeedAndKeyPair,
  generateUserDeviceKeys,
  signPrincipalState,
  toFingerprint,
  type UserDeviceKeys,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { signRootIdentityPop } from "@tearleads/crypto/transparency";
import { bytesToBase64 } from "@tearleads/encoding";
import { LEGAL_TERMS_VERSION } from "@tearleads/validators/legalTerms";
import type { RegistrationRequest } from "@tearleads/validators/request";
import { routeApp } from "../../../src/routeApp";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "../principals/policyProjection";
import { createRegistrationBootstrap } from "../registration/bootstrap";
import {
  createInitialAdminGroupRequest,
  createInitialMemberGroupRequest,
} from "../registration/initialGroups";
import { createSignerDeviceId } from "../registration/signing";

async function createInitialOrganizationPolicy(input: {
  artifactSigner?:
    | {
        readonly signerDeviceId: string;
        readonly signingPrivateKey: Uint8Array;
        readonly signingPublicKey: Uint8Array;
      }
    | undefined;
  identityTrustDomain: string;
  adminGroupId: string;
  encapsulationPublicKey: Uint8Array;
  userEncryptionPublicKey: Uint8Array;
  userDeviceStateHash: string;
  userKeyEpoch: number;
  groupHeads: readonly {
    readonly keyEpoch: number;
    readonly keyFingerprint: string;
    readonly principalId: string;
    readonly principalType: "group";
    readonly stateHash: string;
    readonly version: number;
  }[];
  memberGroupId: string;
  organizationId: string;
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  userId: string;
}): Promise<RegistrationRequest["initialOrganizationPolicy"]> {
  const organizationKem = generateKemSeedAndKeyPair();
  const projection = [
    {
      userId: input.userId,
      role: "admin" as const,
      identityBundleFingerprint:
        await computeUserIdentityBundleFingerprint(input),
    },
  ];
  const payloadCiphertext = bytesToBase64(
    new TextEncoder().encode(
      JSON.stringify({
        version: 2,
        organizationId: input.organizationId,
        adminGroupId: input.adminGroupId,
        memberGroupId: input.memberGroupId,
        groupHeads: input.groupHeads,
      }),
    ),
  );
  const [memberEnvelope] = await wrapDekForRecipients(
    organizationKem.secretKey,
    [input.userEncryptionPublicKey],
  );

  if (!memberEnvelope) {
    throw new Error("Failed to wrap organization key for test user");
  }
  const memberEnvelopes = [
    {
      userId: input.userId,
      userDeviceStateHash: input.userDeviceStateHash,
      userKeyEpoch: input.userKeyEpoch,
      memberKeyFingerprint: await toFingerprint(input.userEncryptionPublicKey),
      kemCipherText: bytesToBase64(memberEnvelope.kemCipherText),
      wrappedKey: bytesToBase64(memberEnvelope.wrappedKey),
    },
  ];
  const signerPublicKey =
    input.artifactSigner?.signingPublicKey ?? input.signingPublicKey;
  const signerPrivateKey =
    input.artifactSigner?.signingPrivateKey ?? input.signingPrivateKey;
  const signerUserKeyFingerprint = await toFingerprint(signerPublicKey);
  const state = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: "organization",
      principalId: input.organizationId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(organizationKem.publicKey),
      keyFingerprint: await toFingerprint(organizationKem.publicKey),
      members: [{ userId: input.userId }],
      memberEnvelopes,
      projection,
      grants: [],
      payloadCiphertext,
      externalAuthority: null,
      signedAt: new Date("2026-04-07T00:00:00.000Z").toISOString(),
      signerDeviceId:
        input.artifactSigner?.signerDeviceId ??
        createSignerDeviceId(signerUserKeyFingerprint),
      signerUserId: input.userId,
      signerUserKeyFingerprint,
    }),
    signerPrivateKey,
  );

  return {
    state,
    encryptedPayload: {
      ciphertext: payloadCiphertext,
    },
    projection,
    grants: [],
    memberEnvelopes,
  };
}

export async function submitRegistration(
  signingPublicKey: Uint8Array,
  signingPrivateKey: Uint8Array,
  encapsulationPublicKey: Uint8Array,
  options: Parameters<typeof createRegistrationRequestBody>[3] = {},
): Promise<Response> {
  const path = options.identityTrustDomain
    ? `${options.identityTrustDomain}/auth/register`
    : "/auth/register";
  return routeApp.request(path, {
    method: "POST",
    headers: {
      "cf-connecting-ip": "198.51.100.10",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(
      await createRegistrationRequestBody(
        signingPublicKey,
        signingPrivateKey,
        encapsulationPublicKey,
        options,
      ),
    ),
  });
}

export async function createRegistrationRequestBody(
  signingPublicKey: Uint8Array,
  signingPrivateKey: Uint8Array,
  encapsulationPublicKey: Uint8Array,
  options: {
    artifactSigner?:
      | {
          readonly signerDeviceId: string;
          readonly signingPrivateKey: Uint8Array;
          readonly signingPublicKey: Uint8Array;
        }
      | undefined;
    identityTrustDomain?: string;
    userId?: string | undefined;
    organizationId?: string | undefined;
    rootContainerId?: string | undefined;
    device?: UserDeviceKeys | undefined;
    userKeyEpochSecret?: Uint8Array | undefined;
    existingUserEncryption?:
      | {
          readonly userDeviceStateHash: string;
          readonly userKeyEpoch: number;
          readonly userEncryptionPublicKey: Uint8Array;
        }
      | undefined;
    onGenesisStateHash?: ((stateHash: string) => void) | undefined;
    includeOrganizationProfileDocument?: boolean | undefined;
    includeRosterProfileDocument?: boolean | undefined;
    includeTrashSystemContainer?: boolean | undefined;
  } = {},
): Promise<RegistrationRequest> {
  const identityTrustDomain =
    options.identityTrustDomain ?? API_TEST_IDENTITY_TRUST_DOMAIN;
  const userId = options.userId ?? crypto.randomUUID();
  const organizationId = options.organizationId ?? crypto.randomUUID();
  const rootContainerId = options.rootContainerId ?? crypto.randomUUID();
  const organizationMetadataContainerId = crypto.randomUUID();
  const rosterProfileContainerId = options.includeRosterProfileDocument
    ? crypto.randomUUID()
    : undefined;
  const device = options.device ?? generateUserDeviceKeys();
  const userKeyEpochSecret =
    options.userKeyEpochSecret ?? createUserKeyEpochSecret();
  const userEncryptionKeyPair = deriveUserEncryptionKeyPair(userKeyEpochSecret);
  const genesisDeviceState = await authorUserDeviceState({
    identity: {
      userId,
      rootSigningPublicKey: signingPublicKey,
      rootRecoveryPublicKey: encapsulationPublicKey,
    },
    progress: null,
    addDevices: [
      {
        deviceId: device.deviceId,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        label: null,
        descriptor: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [userKeyEpochSecret],
    signer: {
      kind: "root",
      signingPrivateKey,
    },
    signedAt: new Date("2026-04-07T00:00:00.000Z").toISOString(),
  });
  const genesisStateHash = genesisDeviceState.progress.stateHashes[0];
  if (!genesisStateHash) {
    throw new Error("Failed to derive genesis user device state hash");
  }
  options.onGenesisStateHash?.(genesisStateHash);
  const targetUserEncryptionPublicKey =
    options.existingUserEncryption?.userEncryptionPublicKey ??
    userEncryptionKeyPair.publicKey;
  const targetUserDeviceStateHash =
    options.existingUserEncryption?.userDeviceStateHash ?? genesisStateHash;
  const targetUserKeyEpoch = options.existingUserEncryption?.userKeyEpoch ?? 1;
  const initialAdminGroup = await createInitialAdminGroupRequest({
    artifactSigner: options.artifactSigner,
    identityTrustDomain,
    encapsulationPublicKey,
    userEncryptionPublicKey: targetUserEncryptionPublicKey,
    userDeviceStateHash: targetUserDeviceStateHash,
    userKeyEpoch: targetUserKeyEpoch,
    grants: [
      { containerId: rootContainerId, accessLevel: "admin" },
      { containerId: organizationMetadataContainerId, accessLevel: "admin" },
      ...(rosterProfileContainerId
        ? [
            {
              containerId: rosterProfileContainerId,
              accessLevel: "admin" as const,
            },
          ]
        : []),
    ],
    signingPrivateKey,
    signingPublicKey,
    userId,
  });
  const initialMemberGroup = await createInitialMemberGroupRequest({
    artifactSigner: options.artifactSigner,
    identityTrustDomain,
    encapsulationPublicKey,
    userEncryptionPublicKey: targetUserEncryptionPublicKey,
    userDeviceStateHash: targetUserDeviceStateHash,
    userKeyEpoch: targetUserKeyEpoch,
    grants: [
      { containerId: organizationMetadataContainerId, accessLevel: "read" },
      ...(rosterProfileContainerId
        ? [
            {
              containerId: rosterProfileContainerId,
              accessLevel: "read" as const,
            },
          ]
        : []),
    ],
    signingPrivateKey,
    signingPublicKey,
    userId,
  });
  const rootBootstrap = await createRegistrationBootstrap({
    adminGroup: initialAdminGroup,
    artifactSigner: options.artifactSigner,
    encapsulationPublicKey: targetUserEncryptionPublicKey,
    memberGroup: initialMemberGroup,
    organizationId,
    organizationMetadataContainerId,
    ...(rosterProfileContainerId ? { rosterProfileContainerId } : {}),
    includeTrashSystemContainer: options.includeTrashSystemContainer,
    ...(options.includeRosterProfileDocument
      ? { rosterProfileDocumentId: crypto.randomUUID() }
      : {}),
    ...(options.includeOrganizationProfileDocument
      ? { organizationProfileDocumentId: crypto.randomUUID() }
      : {}),
    rootContainerId,
    signingPrivateKey,
    signingPublicKey,
    userId,
  });

  const signedRootIdentityPop = await signRootIdentityPop({
    deterministic: true,
    identityTrustDomain,
    rootRecoveryPublicKey: encapsulationPublicKey,
    rootSigningPublicKey: signingPublicKey,
    rootSigningSecretKey: signingPrivateKey,
    signedAt: new Date("2026-04-07T00:00:00.000Z").toISOString(),
    userId,
  });
  const rootIdentityPop: RegistrationRequest["rootIdentityPop"] = JSON.parse(
    signedRootIdentityPop.signedJson,
  );

  return {
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    userId,
    organizationId,
    rootContainerId,
    signingPublicKey: bytesToBase64(signingPublicKey),
    encapsulationPublicKey: bytesToBase64(encapsulationPublicKey),
    initialUserDeviceState: genesisDeviceState.bundle,
    rootIdentityPop,
    initialAdminGroup,
    initialMemberGroup,
    initialOrganizationPolicy: await createInitialOrganizationPolicy({
      artifactSigner: options.artifactSigner,
      identityTrustDomain,
      adminGroupId: initialAdminGroup.groupId,
      encapsulationPublicKey,
      userEncryptionPublicKey: targetUserEncryptionPublicKey,
      userDeviceStateHash: targetUserDeviceStateHash,
      userKeyEpoch: targetUserKeyEpoch,
      groupHeads: await Promise.all(
        [initialAdminGroup, initialMemberGroup]
          .sort((left, right) => left.groupId.localeCompare(right.groupId))
          .map(async (group) => ({
            principalType: "group" as const,
            principalId: group.groupId,
            version: group.initialGroupPolicy.state.version,
            keyEpoch: group.initialGroupPolicy.state.keyEpoch,
            stateHash: await computePrincipalStateHash(
              group.initialGroupPolicy.state,
            ),
            keyFingerprint: group.initialGroupPolicy.state.keyFingerprint,
          })),
      ),
      memberGroupId: initialMemberGroup.groupId,
      organizationId,
      signingPrivateKey,
      signingPublicKey,
      userId,
    }),
    initialRootContainer: rootBootstrap.initialRootContainer,
    initialRootMetadataDocument: rootBootstrap.initialRootMetadataDocument,
    ...(rootBootstrap.initialSystemContainers
      ? { initialSystemContainers: rootBootstrap.initialSystemContainers }
      : {}),
    ...(rootBootstrap.initialRosterProfileContainer
      ? {
          initialRosterProfileContainer:
            rootBootstrap.initialRosterProfileContainer,
        }
      : {}),
    ...(rootBootstrap.initialRosterProfileDocument
      ? {
          initialRosterProfileDocument:
            rootBootstrap.initialRosterProfileDocument,
        }
      : {}),
    initialOrganizationMetadataContainer:
      rootBootstrap.initialOrganizationMetadataContainer,
    ...(rootBootstrap.initialOrganizationProfileDocument
      ? {
          initialOrganizationProfileDocument:
            rootBootstrap.initialOrganizationProfileDocument,
        }
      : {}),
  };
}
