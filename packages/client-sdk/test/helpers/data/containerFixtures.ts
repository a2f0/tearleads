import { expect } from "bun:test";
import {
  type ContainerAccessEventBody,
  type ContainerAccessLevel,
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
  type ContainerDirectGrant,
  type ContainerKekRecipientTarget,
  type ContainerKeyEpoch,
  type ContainerRevokeAccessEventBody,
  computeAccessEventBodyHash,
  computeAccessManifestHash,
  computeContainerKekMaterialId,
  computeContainerKekRecipientTargetHash,
  computeContainerKeyEpochHash,
  deriveContainerAccessManifest,
  deriveContainerKekWrappingPublicKey,
  deriveUserRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  type KeyingCanonicalJson,
  type ReferencedUserDeviceHead,
  removeReferencedUserDeviceHead,
  signAccessEvent,
  toFingerprint,
  type UserDeviceChainProgress,
  type VerifiedAccessEvent,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  verifyContainerAccessManifest,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { createContainerManifestFixture as createCryptoContainerManifestFixture } from "@tearleads/crypto/container-access-test-fixtures";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { registerContainerManifestBundles } from "@tearleads/test-utils";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import type { ContainerMutationAuthor } from "../../../src/data/containers/shared/types";
import {
  createAuthor,
  createUserContainerWrap,
} from "./documentFixturePrimitives";
import {
  createTestTrustedUserIdentity,
  createTestTrustedUserIdentityResolver,
} from "./trustedUserIdentity";
import {
  createTestUserDeviceState,
  TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
  withTestUserDeviceChain,
} from "./userEncryptionKeyFixtures";

export { createContainerMutationResponseFromRequest as createMutationResponseFromRequest } from "@tearleads/test-utils";
export {
  createAuthor,
  createDeepNonCanonicalRecord,
  createUserContainerWrap,
} from "./documentFixturePrimitives";

export const SIGNED_AT = "2026-04-28T12:00:00.000Z";

async function signContainerEvent(input: {
  body: ContainerAccessEventBody;
  dependencyManifestHashes: readonly string[];
  eventId: string;
  objectId: string;
  organizationId: string;
  previousManifestHash: string | null;
  signer: ContainerMutationAuthor;
  signingPublicKey: Uint8Array;
}): Promise<VerifiedAccessEvent> {
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: input.eventId,
      eventType: input.body.eventType,
      objectKind: "container",
      objectId: input.objectId,
      organizationId: input.organizationId,
      previousManifestHash: input.previousManifestHash,
      dependencyManifestHashes: [...input.dependencyManifestHashes],
      bodyHash: await computeAccessEventBodyHash(
        input.body as unknown as KeyingCanonicalJson,
      ),
      signerUserId: input.signer.signerUserId,
      signerDeviceId: input.signer.signerDeviceId,
      signerKeyFingerprint: input.signer.signerKeyFingerprint,
      signedAt: SIGNED_AT,
    },
    input.signer.signerPrivateKey,
  );
  const verified = await verifySignedAccessEvent({
    body: input.body as unknown as KeyingCanonicalJson,
    event,
    signerPublicKey: input.signingPublicKey,
  });

  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}

export async function createContainerManifestFixture(input: {
  author: ContainerMutationAuthor;
  containerId: string;
  containerKeyEpochId: string;
  containerKeyPublicKey?: string;
  directGrants: readonly ContainerDirectGrant[];
  eventId: string;
  metadataDocumentId: string;
  organizationId: string;
  referencedPrincipalHeads: ContainerAccessManifestState["referencedPrincipalHeads"];
  referencedUserDeviceHeads?: readonly ReferencedUserDeviceHead[];
  signingPublicKey: Uint8Array;
}): Promise<VerifiedContainerAccessManifest> {
  const referencedUserDeviceHeads: ReferencedUserDeviceHead[] =
    input.referencedUserDeviceHeads
      ? [...input.referencedUserDeviceHeads]
      : input.directGrants
          .filter((grant) => grant.subjectType === "user")
          .map((grant) => ({
            keyFingerprint: "0".repeat(64),
            userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
            userId: grant.subjectId,
            userKeyEpoch: 1,
          }));
  const body: ContainerCreateAccessEventBody = {
    containerKeyPublicKey:
      input.containerKeyPublicKey ??
      containerWrappingPublicKeyForTest(input.containerKeyEpochId),
    systemSlot: null,
    eventType: "container.create",
    parentContainerId: null,
    parentManifestHash: null,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId: input.containerKeyEpochId,
    directGrants: [...input.directGrants],
    referencedPrincipalHeads: [...input.referencedPrincipalHeads],
    referencedUserDeviceHeads,
  };
  const verifiedEvent = await signContainerEvent({
    body,
    dependencyManifestHashes: [],
    eventId: input.eventId,
    objectId: input.containerId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    signer: input.author,
    signingPublicKey: input.signingPublicKey,
  });
  const fixture = await createCryptoContainerManifestFixture({
    containerKeyPublicKey:
      input.containerKeyPublicKey ??
      containerWrappingPublicKeyForTest(input.containerKeyEpochId),
    containerId: input.containerId,
    containerKeyEpochId: input.containerKeyEpochId,
    directGrants: input.directGrants,
    event: verifiedEvent,
    metadataDocumentId: input.metadataDocumentId,
    organizationId: input.organizationId,
    referencedPrincipalHeads: input.referencedPrincipalHeads,
    referencedUserDeviceHeads,
  });
  const verified = await verifyContainerAccessManifest({
    event: verifiedEvent,
    expectedManifestHash: fixture.manifestHash,
    manifest: fixture.manifest,
    parentContainerPath: [],
    previousManifest: null,
    principalPolicies: [],
  });
  expect(verified.ok).toBe(true);
  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}

export async function createContainerRevokeManifestFixture(input: {
  author: ContainerMutationAuthor;
  containerId: string;
  containerKeyEpochId: string;
  containerKeyPublicKey?: string;
  eventId: string;
  keyringHash: string;
  organizationId: string;
  predecessorBridgeHash: string;
  previousManifest: VerifiedContainerAccessManifest;
  subjectId: string;
  subjectType: ContainerRevokeAccessEventBody["subjectType"];
  signingPublicKey: Uint8Array;
}): Promise<VerifiedContainerAccessManifest> {
  const remainingUserHeads =
    input.subjectType === "user"
      ? removeReferencedUserDeviceHead(
          input.previousManifest.state.referencedUserDeviceHeads,
          { subjectId: input.subjectId, subjectType: "user" },
        )
      : [...input.previousManifest.state.referencedUserDeviceHeads];
  const body: ContainerRevokeAccessEventBody = {
    containerKeyPublicKey:
      input.containerKeyPublicKey ??
      containerWrappingPublicKeyForTest(input.containerKeyEpochId),
    eventType: "container.revoke",
    parentManifestHash: null,
    containerKeyEpochId: input.containerKeyEpochId,
    keyringHash: input.keyringHash,
    predecessorBridgeHash: input.predecessorBridgeHash,
    referencedUserDeviceHeads: remainingUserHeads,
    subjectId: input.subjectId,
    subjectType: input.subjectType,
  };
  const verifiedEvent = await signContainerEvent({
    body,
    dependencyManifestHashes: [input.previousManifest.manifestHash],
    eventId: input.eventId,
    objectId: input.containerId,
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifest.manifestHash,
    signer: input.author,
    signingPublicKey: input.signingPublicKey,
  });
  const state: ContainerAccessManifestState = {
    ...input.previousManifest.state,
    containerKeyPublicKey: body.containerKeyPublicKey,
    epoch: input.previousManifest.state.epoch + 1,
    previousManifestHash: input.previousManifest.manifestHash,
    eventHash: verifiedEvent.eventHash,
    containerKeyEpochId: input.containerKeyEpochId,
    directGrants: input.previousManifest.state.directGrants.filter(
      (grant) =>
        grant.subjectType !== input.subjectType ||
        grant.subjectId !== input.subjectId,
    ),
    referencedPrincipalHeads:
      input.subjectType === "user"
        ? [...input.previousManifest.state.referencedPrincipalHeads]
        : input.previousManifest.state.referencedPrincipalHeads.filter(
            (head) =>
              head.principalType !== input.subjectType ||
              head.principalId !== input.subjectId,
          ),
    referencedUserDeviceHeads: remainingUserHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const verified = await verifyContainerAccessManifest({
    event: verifiedEvent,
    expectedManifestHash: manifestHash,
    manifest,
    previousContainerPath: [input.previousManifest],
    previousManifest: input.previousManifest,
    principalPolicies: [],
  });
  expect(verified.ok).toBe(true);
  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}

export async function createParentProjection(input?: {
  existingUserRecipient?: {
    accessLevel: ContainerAccessLevel;
    publicKey: Uint8Array;
    recipientKeyEpochId: string;
    userDeviceHead?: ReferencedUserDeviceHead;
    userDeviceProgress?: UserDeviceChainProgress;
    userId: string;
  };
}): Promise<{
  author: ContainerMutationAuthor;
  encapsulationPublicKey: Uint8Array;
  parentContainerKek: Uint8Array;
  parentKekState: VerifiedContainerKekState;
  projection: ContainerWriterProjectionResponse;
  secretKey: Uint8Array;
  signingPublicKey: Uint8Array;
  userDeviceProgress: UserDeviceChainProgress;
  userEncryptionPublicKey: Uint8Array;
  userId: string;
}> {
  const userId = "user-1";
  const organizationId = "organization-1";
  const containerId = "parent-container";
  const keyPair = generateKemSeedAndKeyPair();
  const parentContainerKek = crypto.getRandomValues(new Uint8Array(32));
  const containerKeyEpochId = await computeContainerKekMaterialId({
    containerId,
    keyEpoch: 1,
    keyMaterial: parentContainerKek,
  });
  const { author, signingPublicKey } = await createAuthor({
    organizationId,
    userId,
  });
  const ownerDevice = await createTestUserDeviceState({
    encapsulationKeyPair: keyPair,
    signingKeyPair: {
      signingPrivateKey: author.signerPrivateKey,
      signingPublicKey,
    },
    userId,
  });
  const existingRecipientHead: ReferencedUserDeviceHead | null =
    input?.existingUserRecipient
      ? (input.existingUserRecipient.userDeviceHead ?? {
          keyFingerprint: await toFingerprint(
            input.existingUserRecipient.publicKey,
          ),
          userDeviceStateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
          userId: input.existingUserRecipient.userId,
          userKeyEpoch: 1,
        })
      : null;
  const referencedUserDeviceHeads = [
    ownerDevice.referencedHead,
    ...(existingRecipientHead ? [existingRecipientHead] : []),
  ];
  const parentManifest = await createContainerManifestFixture({
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId,
      keyMaterial: parentContainerKek,
    }),
    author,
    containerId,
    containerKeyEpochId,
    directGrants: [
      {
        subjectType: "user",
        subjectId: userId,
        accessLevel: "admin",
      },
      ...(input?.existingUserRecipient
        ? [
            {
              subjectType: "user" as const,
              subjectId: input.existingUserRecipient.userId,
              accessLevel: input.existingUserRecipient.accessLevel,
            },
          ]
        : []),
    ],
    eventId: "parent-container-event-1",
    metadataDocumentId: "parent-container-metadata-document",
    organizationId,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads,
    signingPublicKey,
  });
  const recipientKeyEpochId = deriveUserRecipientKeyEpochId(
    ownerDevice.userEncryptionKey,
  );
  const wrap = await createUserContainerWrap({
    containerKeyEpochId,
    containerKek: parentContainerKek,
    publicKey: ownerDevice.userEncryptionKey.publicKey,
    recipientKeyEpochId,
    userId,
    wrapManifestHash: parentManifest.manifestHash,
  });
  const keyEpoch: ContainerKeyEpoch = {
    id: containerKeyEpochId,
    containerId,
    keyEpoch: 1,
    accessManifestHash: parentManifest.manifestHash,
    parentContainerKeyEpochId: null,
    createdByEventHash: parentManifest.event.eventHash,
    createdByManifestHash: parentManifest.manifestHash,
  };
  const recipientTargets: ContainerKekRecipientTarget[] = [
    {
      recipientKind: "user",
      recipientId: userId,
      recipientKeyEpochId,
      recipientKeyFingerprint: wrap.recipientKeyFingerprint,
    },
  ];
  const wraps = [wrap];
  if (input?.existingUserRecipient) {
    const existingWrap = await createUserContainerWrap({
      containerKeyEpochId,
      containerKek: parentContainerKek,
      publicKey: input.existingUserRecipient.publicKey,
      recipientKeyEpochId: input.existingUserRecipient.recipientKeyEpochId,
      userId: input.existingUserRecipient.userId,
      wrapManifestHash: parentManifest.manifestHash,
    });
    recipientTargets.push({
      recipientKind: "user",
      recipientId: input.existingUserRecipient.userId,
      recipientKeyEpochId: input.existingUserRecipient.recipientKeyEpochId,
      recipientKeyFingerprint: existingWrap.recipientKeyFingerprint,
    });
    wraps.push(existingWrap);
  }
  const keyEpochHash = await computeContainerKeyEpochHash(keyEpoch);
  const parentKekState = {
    containerId,
    accessManifestHash: parentManifest.manifestHash,
    containerKeyEpochId,
    containerKeyEpoch: 1,
    keyEpoch,
    keyEpochHash,
    keyTargetHash:
      await computeContainerKekRecipientTargetHash(recipientTargets),
    containerManifestHistory: [],
    keyring: null,
    parentContainerKeyEpochId: null,
    recipientTargets,
    wraps,
  } as unknown as VerifiedContainerKekState;

  const projection: ContainerWriterProjectionResponse = {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    containerId,
    organizationId,
    path: [
      parentManifest as unknown as ContainerWriterProjectionResponse["path"][number],
    ],
    containerKeks: [
      parentKekState as unknown as ContainerWriterProjectionResponse["containerKeks"][number],
    ],
  };
  // Mutation requests cite this head by hash; let the response fake find it.
  registerContainerManifestBundles(projection.path);

  return {
    author,
    encapsulationPublicKey: keyPair.publicKey,
    parentContainerKek,
    parentKekState,
    projection,
    secretKey: ownerDevice.userEncryptionKeyPair.secretKey,
    signingPublicKey,
    userDeviceProgress: ownerDevice.progress,
    userEncryptionPublicKey: ownerDevice.userEncryptionKey.publicKey,
    userId,
  };
}

export function createParentProjectionUserKeyResolver(
  parent: Awaited<ReturnType<typeof createParentProjection>>,
) {
  return withTestUserDeviceChain(
    createTestTrustedUserIdentityResolver({
      encapsulationPublicKey: parent.encapsulationPublicKey,
      signingKeyFingerprint: parent.author.signerKeyFingerprint,
      signingPublicKey: parent.signingPublicKey,
      userId: parent.userId,
    }),
    [{ progress: parent.userDeviceProgress, userId: parent.userId }],
  );
}

/**
 * Trusted-identity resolver handing every requested user the same recipient
 * key material — the shape share/revoke tests use for the peer being granted
 * or losing access.
 */
export function createRecipientIdentityResolver(input: {
  encapsulationPublicKey: Uint8Array;
  signingKeyFingerprint: string;
  signingPublicKey: Uint8Array;
}) {
  return Object.assign(
    async (userId: string) =>
      createTestTrustedUserIdentity({ ...input, userId }),
    {
      userDeviceChain: async (identity: { readonly userId: string }) => {
        const resolver = createTestTrustedUserIdentityResolver({
          ...input,
          userId: identity.userId,
        });
        const trusted = await resolver(identity.userId);
        return trusted && resolver.userDeviceChain
          ? resolver.userDeviceChain(trusted)
          : null;
      },
    },
  );
}

export {
  substituteFirstProjectionUserWrapMaterial,
  tamperFirstProjectionEventSignature,
} from "./containerProjectionTamperFixtures";
