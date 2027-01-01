import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifests,
  containerKeyEpochs,
} from "@tearleads/api-shared/schema";
import {
  type AccessEventType,
  type AccessManifest,
  type ContainerGrantAccessEventBody,
  type ContainerMoveAccessEventBody,
  type ContainerRekeyAccessEventBody,
  computeAccessEventBodyHash,
  computeAccessManifestHash,
  type DocumentLinkAccessEventBody,
  deriveDocumentLinkSetManifest,
  generateSigningSeedAndKeyPair,
  type KeyingCanonicalJson,
  signAccessEvent,
  toFingerprint,
  type VerifiedAccessEvent,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
  verifyAccessManifest,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import {
  KEYRING_HASH,
  PREDECESSOR_BRIDGE_HASH,
} from "@tearleads/crypto/container-access-test-fixtures";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { eq } from "drizzle-orm";
import type { DocumentContentKeyTargetEnvelope } from "../../src/access/read/documentContentKeyStore";
import type { resolveCurrentDocumentKekTargets } from "../../src/access/read/documentKekTargets";
import type { StoreDocumentContentKeyBundleInput } from "../../src/access/shared/internal/documentContentKeyBundleWrites";
import { storeVerifiedAccessManifest } from "../../src/access/write/accessManifestStore";
import { contentKeyEnvelopeFixture } from "./contentKeyEnvelope";
import { hashOf } from "./keyingLabelHash";
import { buildSignedDocumentContentKeyBundleArtifacts } from "./signedDocumentContentKeyBundleFixture";

type ContainerManifestEventBody =
  | ContainerGrantAccessEventBody
  | ContainerMoveAccessEventBody
  | ContainerRekeyAccessEventBody;

async function createVerifiedEvent(input: {
  readonly body: ContainerManifestEventBody | DocumentLinkAccessEventBody;
  readonly dependencyManifestHashes?: readonly string[];
  readonly eventType: AccessEventType;
  readonly objectId: string;
  readonly objectKind: "container" | "document";
  readonly organizationId: string;
  readonly previousManifestHash?: string | null;
}): Promise<VerifiedAccessEvent> {
  const signing = generateSigningSeedAndKeyPair();
  const event = await signAccessEvent(
    {
      version: 1,
      eventId: crypto.randomUUID(),
      eventType: input.eventType,
      objectKind: input.objectKind,
      objectId: input.objectId,
      organizationId: input.organizationId,
      previousManifestHash: input.previousManifestHash ?? null,
      dependencyManifestHashes: [...(input.dependencyManifestHashes ?? [])],
      bodyHash: await computeAccessEventBodyHash(
        input.body as unknown as KeyingCanonicalJson,
      ),
      signerUserId: crypto.randomUUID(),
      signerDeviceId: "device-1",
      signerKeyFingerprint: await toFingerprint(signing.signingPublicKey),
      signedAt: new Date().toISOString(),
    },
    signing.signingPrivateKey,
  );
  const verifiedEvent = await verifySignedAccessEvent({
    body: input.body as unknown as KeyingCanonicalJson,
    event,
    signerPublicKey: signing.signingPublicKey,
  });

  if (!verifiedEvent.ok) {
    throw verifiedEvent.error;
  }

  return verifiedEvent.value;
}

// Production container.grant, .move, and .rekey bodies (crypto's
// containerAccessBodies.ts) all carry the epoch's KEK public key next to its
// id. Move and rekey also carry the rotation's keyring and predecessor bridge
// hashes; the store tests never open those, so crypto's fixed fixture hashes
// stand in for them.
function containerManifestEventBody(input: {
  readonly containerKeyEpochId: string;
  readonly eventType: ContainerManifestEventBody["eventType"];
  readonly parentContainerId: string | null;
  readonly parentManifestHash: string | null;
}): ContainerManifestEventBody {
  const keyState = {
    containerKeyEpochId: input.containerKeyEpochId,
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      input.containerKeyEpochId,
    ),
  };
  const rotation = {
    keyringHash: KEYRING_HASH,
    predecessorBridgeHash: PREDECESSOR_BRIDGE_HASH,
  };

  if (input.eventType === "container.move") {
    return {
      ...keyState,
      ...rotation,
      eventType: input.eventType,
      parentContainerId: input.parentContainerId,
      parentManifestHash: input.parentManifestHash,
      referencedUserDeviceHeads: [],
    };
  }

  if (input.eventType === "container.rekey") {
    // The fixture's state has no direct grants, so it references no heads.
    return {
      ...keyState,
      ...rotation,
      eventType: input.eventType,
      parentManifestHash: input.parentManifestHash,
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    };
  }

  const subjectId = crypto.randomUUID();
  return {
    ...keyState,
    eventType: input.eventType,
    grant: {
      accessLevel: "read",
      subjectId,
      subjectType: "user",
    },
    referencedPrincipalHead: null,
    referencedUserDeviceHead: {
      userId: subjectId,
      userDeviceStateHash: "0".repeat(64),
      userKeyEpoch: 1,
      keyFingerprint: "1".repeat(64),
    },
  };
}

export async function createVerifiedContainerManifest(input: {
  readonly containerKeyEpochId?: string;
  readonly containerId: string;
  readonly eventType?: ContainerManifestEventBody["eventType"];
  readonly epoch?: number;
  readonly organizationId: string;
  readonly parentContainerId?: string | null;
  readonly parentManifestHash?: string | null;
  readonly previousManifestHash?: string | null;
  readonly salt: string;
}): Promise<VerifiedContainerAccessManifest> {
  const containerKeyEpochId =
    input.containerKeyEpochId ?? `${input.containerId}:key-epoch-1`;
  const eventType = input.eventType ?? "container.grant";
  const body = containerManifestEventBody({
    containerKeyEpochId,
    eventType,
    parentContainerId: input.parentContainerId ?? null,
    parentManifestHash: input.parentManifestHash ?? null,
  });
  const event = await createVerifiedEvent({
    body,
    eventType,
    objectKind: "container",
    objectId: input.containerId,
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifestHash ?? null,
  });
  const manifest: AccessManifest = {
    version: 1,
    objectKind: "container",
    objectId: input.containerId,
    organizationId: input.organizationId,
    epoch: input.epoch ?? 1,
    previousManifestHash: input.previousManifestHash ?? null,
    eventHash: event.eventHash,
    structuralHash: await hashOf(`${input.salt}:structural`),
    grantRoot: await hashOf(`${input.salt}:grant-root`),
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
    keyTargetHash: await hashOf(`${input.salt}:key-target`),
  };
  const verifiedManifest = await verifyAccessManifest({
    event,
    expectedManifestHash: await computeAccessManifestHash(manifest),
    expectedObject: { objectKind: "container", objectId: input.containerId },
    expectedPreviousManifestHash: input.previousManifestHash ?? null,
    manifest,
  });

  if (!verifiedManifest.ok) {
    throw verifiedManifest.error;
  }

  return {
    ...verifiedManifest.value,
    state: {
      containerKeyPublicKey: body.containerKeyPublicKey,
      systemSlot: null,
      version: 1,
      containerId: input.containerId,
      organizationId: input.organizationId,
      epoch: input.epoch ?? 1,
      previousManifestHash: input.previousManifestHash ?? null,
      eventHash: event.eventHash,
      parentContainerId: input.parentContainerId ?? null,
      parentManifestHash: input.parentManifestHash ?? null,
      metadataDocumentId: `${input.containerId}:metadata`,
      containerKeyEpochId,
      directGrants: [],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
  } as unknown as VerifiedContainerAccessManifest;
}

export async function createVerifiedDocumentLinkSetManifest(input: {
  readonly containerManifestHashes: readonly string[];
  readonly documentId: string;
  readonly epoch?: number;
  readonly linkedContainerIds: readonly string[];
  readonly organizationId: string;
  readonly previousManifestHash?: string | null;
}): Promise<VerifiedDocumentLinkSetManifest> {
  const [containerId] = input.linkedContainerIds;
  const [containerManifestHash] = input.containerManifestHashes;

  if (containerId === undefined || containerManifestHash === undefined) {
    throw new Error("Expected a linked container for the document link");
  }

  const event = await createVerifiedEvent({
    body: {
      blobRewraps: [],
      eventType: "document.link",
      containerId,
      containerManifestHash,
    },
    dependencyManifestHashes: input.containerManifestHashes,
    eventType: "document.link",
    objectKind: "document",
    objectId: input.documentId,
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifestHash ?? null,
  });
  const state = {
    version: 1 as const,
    documentId: input.documentId,
    organizationId: input.organizationId,
    epoch: input.epoch ?? 1,
    previousManifestHash: input.previousManifestHash ?? null,
    eventHash: event.eventHash,
    linkedContainerIds: [...input.linkedContainerIds].sort(),
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const verifiedManifest = await verifyAccessManifest({
    event,
    expectedManifestHash: await computeAccessManifestHash(manifest),
    expectedObject: { objectKind: "document", objectId: input.documentId },
    expectedPreviousManifestHash: input.previousManifestHash ?? null,
    manifest,
  });

  if (!verifiedManifest.ok) {
    throw verifiedManifest.error;
  }

  return {
    ...verifiedManifest.value,
    state,
  } as unknown as VerifiedDocumentLinkSetManifest;
}

export async function insertContainerKeyEpoch(input: {
  readonly containerId: string;
  readonly keyEpoch?: number;
  readonly keyEpochId: string;
  readonly manifestHash: string;
  readonly parentContainerKeyEpochId?: string | null;
}) {
  const [manifest] = await db
    .select({ eventHash: accessManifests.eventHash })
    .from(accessManifests)
    .where(eq(accessManifests.manifestHash, input.manifestHash))
    .limit(1);

  if (!manifest) {
    throw new Error("Expected stored access manifest for key epoch");
  }

  await db.insert(containerKeyEpochs).values({
    id: input.keyEpochId,
    containerId: input.containerId,
    keyEpoch: input.keyEpoch ?? 1,
    accessManifestHash: input.manifestHash,
    parentContainerKeyEpochId: input.parentContainerKeyEpochId ?? null,
    createdByEventHash: manifest.eventHash,
    createdByManifestHash: input.manifestHash,
  });
}

const STORE_FIXTURE_SIGNER_USER_ID = "00000000-0000-4000-8000-000000000101";
const storeFixtureSigning = generateSigningSeedAndKeyPair();
let storeFixtureSignerFingerprintPromise: Promise<string> | null = null;

function storeFixtureSignerFingerprint(): Promise<string> {
  storeFixtureSignerFingerprintPromise ??= toFingerprint(
    storeFixtureSigning.signingPublicKey,
  );
  return storeFixtureSignerFingerprintPromise;
}

export async function signedDocumentContentKeyBundleInput(input: {
  readonly carried?: StoreDocumentContentKeyBundleInput["carried"];
  readonly contentKeyCommitment?: string | undefined;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly includeSignedBundle?: boolean | undefined;
  readonly linkSetManifestHash?: string | undefined;
  readonly openingContainerManifestHashes?: readonly string[] | undefined;
  readonly targetHash?: string | undefined;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
  readonly resolvedTargets: Awaited<
    ReturnType<typeof resolveCurrentDocumentKekTargets>
  >;
}): Promise<StoreDocumentContentKeyBundleInput> {
  const fingerprint = await storeFixtureSignerFingerprint();
  const linkSetManifestHash =
    input.linkSetManifestHash ?? input.resolvedTargets.linkSetManifestHash;
  const targetHash =
    input.targetHash ?? input.resolvedTargets.documentKeyTargetHash;
  const artifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    contentKeyCommitment: input.contentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.documentId,
    linkSetManifestHash,
    openingContainerManifestHashes:
      input.openingContainerManifestHashes ??
      input.resolvedTargets.linkedContainerManifestHashes,
    organizationId: input.resolvedTargets.organizationId,
    signer: {
      fingerprint,
      signing: storeFixtureSigning,
      userId: STORE_FIXTURE_SIGNER_USER_ID,
    },
  });
  return {
    actorUserId: STORE_FIXTURE_SIGNER_USER_ID,
    ...(input.carried ? { carried: input.carried } : {}),
    contentKeyCommitment: artifacts.contentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.documentId,
    linkSetManifestHash,
    ...(input.includeSignedBundle === false
      ? {}
      : {
          predecessorBridge: artifacts.predecessorBridge,
          sealedKeyring: artifacts.sealedKeyring,
          signedBundle: artifacts.signedBundle,
        }),
    resolveSignerPublicKey: async () => storeFixtureSigning.signingPublicKey,
    targetHash,
    targets: input.targets,
  };
}

export function targetEnvelopes(
  targets: Awaited<ReturnType<typeof resolveCurrentDocumentKekTargets>>,
  suffix = "initial",
): DocumentContentKeyTargetEnvelope[] {
  return targets.targets.map((target) => ({
    ...target,
    ...contentKeyEnvelopeFixture("Document", `${target.containerId}:${suffix}`),
  }));
}

/**
 * Stores a container manifest as its head, with the key epoch it names. Only
 * for first and rotating manifests, whose epoch is also the key epoch.
 */
export async function storeContainerHead({
  parentContainerKeyEpochId,
  ...input
}: Parameters<typeof createVerifiedContainerManifest>[0] & {
  readonly parentContainerKeyEpochId?: string;
}) {
  const containerKeyEpochId =
    input.containerKeyEpochId ?? `${input.containerId}:key-epoch-1`;
  const verifiedManifest = await createVerifiedContainerManifest({
    ...input,
    containerKeyEpochId,
  });
  await storeVerifiedAccessManifest({ verifiedManifest }, db);
  await insertContainerKeyEpoch({
    containerId: input.containerId,
    keyEpoch: input.epoch ?? 1,
    keyEpochId: containerKeyEpochId,
    manifestHash: verifiedManifest.manifestHash,
    parentContainerKeyEpochId: parentContainerKeyEpochId ?? null,
  });
  return verifiedManifest;
}

export async function storeDocumentLinkSet(
  input: Parameters<typeof createVerifiedDocumentLinkSetManifest>[0],
) {
  const verifiedManifest = await createVerifiedDocumentLinkSetManifest(input);
  await storeVerifiedAccessManifest({ verifiedManifest }, db);
  return verifiedManifest;
}

export async function storeContainerHeadPair() {
  const organizationId = crypto.randomUUID();
  const firstContainerId = crypto.randomUUID();
  const secondContainerId = crypto.randomUUID();
  return {
    firstContainer: await storeContainerHead({
      containerId: firstContainerId,
      organizationId,
      salt: "first",
    }),
    firstContainerId,
    organizationId,
    secondContainer: await storeContainerHead({
      containerId: secondContainerId,
      organizationId,
      salt: "second",
    }),
    secondContainerId,
  };
}

export async function setupDocumentTargets(linkedContainerCount: 1 | 2) {
  const documentId = crypto.randomUUID();
  const containers = await storeContainerHeadPair();
  const { firstContainer, firstContainerId, organizationId } = containers;
  const { secondContainer, secondContainerId } = containers;

  const linkedContainerIds =
    linkedContainerCount === 1
      ? [firstContainerId]
      : [firstContainerId, secondContainerId];
  const containerManifestHashes =
    linkedContainerCount === 1
      ? [firstContainer.manifestHash]
      : [firstContainer.manifestHash, secondContainer.manifestHash];
  const documentManifest = await storeDocumentLinkSet({
    containerManifestHashes,
    documentId,
    linkedContainerIds,
    organizationId,
  });

  return { ...containers, documentId, documentManifest };
}
