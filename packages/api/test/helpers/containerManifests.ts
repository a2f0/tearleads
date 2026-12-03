import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import {
  type AccessEvent,
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
  type ContainerKeyEpoch,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  compareCanonicalStrings,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  type KeyingCanonicalJson,
  signAccessEvent,
  type UnsignedAccessEvent,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  verifyContainerAccessManifest,
  verifyContainerKekState,
  verifySignedAccessEvent,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { createTestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { storeVerifiedAccessManifest } from "../../src/access/write/accessManifestStore";
import { storeVerifiedContainerKekState } from "../../src/access/write/containerKekStore";
import {
  asVerifiedContainerManifest,
  loadPrincipalPoliciesForContainerPaths,
} from "./containerMutationRotations";

const SIGNED_AT = "2026-05-05T00:00:00.000Z";

async function signContainerEvent(input: {
  body: ContainerCreateAccessEventBody;
  containerId: string;
  dependencyManifestHashes: readonly string[];
  organizationId: string;
  signerKeyFingerprint: string;
  signerPrivateKey: Uint8Array;
  signerUserId: string;
}): Promise<{ event: AccessEvent; eventHash: string }> {
  const unsigned: UnsignedAccessEvent = {
    version: 1,
    eventId: crypto.randomUUID(),
    eventType: "container.create",
    objectKind: "container",
    objectId: input.containerId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    dependencyManifestHashes: [...input.dependencyManifestHashes],
    bodyHash: await computeAccessEventBodyHash(
      input.body as unknown as KeyingCanonicalJson,
    ),
    signerUserId: input.signerUserId,
    signerDeviceId: `signing-key:${input.signerKeyFingerprint}`,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signedAt: SIGNED_AT,
  };
  const event = await signAccessEvent(unsigned, input.signerPrivateKey);

  return {
    event,
    eventHash: await computeAccessEventHash(event),
  };
}

export async function storeChildContainerAccessManifest(input: {
  childContainerId: string;
  dependencyManifestHashes: readonly string[];
  directGrants?: ContainerCreateAccessEventBody["directGrants"];
  metadataDocumentId: string;
  organizationId: string;
  owner: ReturnType<typeof createTestUser>;
  parentContainerId: string;
  parentManifestHash: string;
  referencedPrincipalHeads?: ContainerCreateAccessEventBody["referencedPrincipalHeads"];
  referencedUserDeviceHeads?: ContainerCreateAccessEventBody["referencedUserDeviceHeads"];
  systemSlot?: ContainerCreateAccessEventBody["systemSlot"];
}) {
  const containerKeyEpochId = crypto.randomUUID();
  const directGrants = [...(input.directGrants ?? [])].sort((left, right) =>
    compareCanonicalStrings(
      `${left.subjectType}:${left.subjectId}`,
      `${right.subjectType}:${right.subjectId}`,
    ),
  );
  const referencedPrincipalHeads = [
    ...(input.referencedPrincipalHeads ?? []),
  ].sort((left, right) =>
    compareCanonicalStrings(
      `${left.principalType}:${left.principalId}`,
      `${right.principalType}:${right.principalId}`,
    ),
  );
  const referencedUserDeviceHeads = [
    ...(input.referencedUserDeviceHeads ?? []),
  ].sort((left, right) => compareCanonicalStrings(left.userId, right.userId));
  const body: ContainerCreateAccessEventBody = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    systemSlot: input.systemSlot ?? null,
    eventType: "container.create",
    parentContainerId: input.parentContainerId,
    parentManifestHash: input.parentManifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId,
    directGrants,
    referencedPrincipalHeads,
    referencedUserDeviceHeads,
  };
  const { event, eventHash } = await signContainerEvent({
    body,
    containerId: input.childContainerId,
    dependencyManifestHashes: input.dependencyManifestHashes,
    organizationId: input.organizationId,
    signerKeyFingerprint: input.owner.fingerprint,
    signerPrivateKey: input.owner.signing.signingPrivateKey,
    signerUserId: input.owner.userId,
  });
  const state: ContainerAccessManifestState = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    systemSlot: input.systemSlot ?? null,
    version: 1,
    containerId: input.childContainerId,
    organizationId: input.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    parentContainerId: input.parentContainerId,
    parentManifestHash: input.parentManifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId,
    directGrants: body.directGrants,
    referencedPrincipalHeads: body.referencedPrincipalHeads,
    referencedUserDeviceHeads: body.referencedUserDeviceHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const verifiedManifest: VerifiedContainerAccessManifest = {
    event: {
      event,
      body: body as unknown as KeyingCanonicalJson,
      eventHash,
    },
    manifest,
    manifestHash,
    state,
  } as VerifiedContainerAccessManifest;

  await storeVerifiedAccessManifest({ verifiedManifest }, db);
  return manifestHash;
}

export async function organizationIdForContainer(
  containerId: string,
): Promise<string> {
  const rows = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, containerId))
    .limit(1);
  const organizationId = rows[0]?.organizationId;
  if (!organizationId) {
    throw new Error(`container ${containerId} has no organization`);
  }
  return organizationId;
}

/**
 * Persists a signed direct-grant mutation directly to storage, bypassing route
 * policy guards to seed pre-policy state for rejection/recovery tests.
 */
export async function storeLegacyDirectUserGrantMutation(input: {
  readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
  readonly parent: AccessManifestBundleWire;
  readonly parentKekState: VerifiedContainerKekState;
  readonly previous: AccessManifestBundleWire;
  readonly request: ContainerMutationRequest;
  readonly signer: ReturnType<typeof createTestUser>;
}): Promise<{
  readonly bundle: AccessManifestBundleWire;
  readonly kekState: VerifiedContainerKekState;
}> {
  const previousManifest = asVerifiedContainerManifest(input.previous);
  const parentManifest = asVerifiedContainerManifest(input.parent);
  const containerManifestHistory = (
    input.containerManifestHistory ?? [input.previous]
  ).map(asVerifiedContainerManifest);
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    [input.parent, input.previous],
  ]);
  const verifiedEvent = await verifySignedAccessEvent({
    body: input.request.body as KeyingCanonicalJson,
    event: input.request.event as unknown as AccessEvent,
    signerPublicKey: input.signer.signing.signingPublicKey,
  });
  invariant(verifiedEvent.ok, "expected valid signed grant event");
  const verifiedManifestResult = await verifyContainerAccessManifest({
    event: verifiedEvent.value,
    expectedManifestHash: input.request.expectedManifestHash,
    previousContainerPath: [parentManifest, previousManifest],
    previousManifest,
    principalPolicies,
  });
  invariant(
    verifiedManifestResult.ok,
    verifiedManifestResult.ok
      ? ""
      : `expected valid container manifest: ${verifiedManifestResult.error.message}`,
  );
  const verifiedManifest = verifiedManifestResult.value;
  const verifiedKek = await verifyContainerKekState({
    containerManifest: verifiedManifest,
    containerManifestHistory,
    keyEpoch: input.request.keyEpoch as unknown as ContainerKeyEpoch,
    parentKekState: input.parentKekState,
    parentManifestHistory: [parentManifest],
    principalPolicies,
    userRecipientKeys:
      (input.request
        .userRecipientKeys as unknown as readonly ContainerUserRecipientKey[]) ??
      [],
    wraps: input.request.wraps as unknown as readonly ContainerKeyWrap[],
  });
  invariant(
    verifiedKek.ok,
    verifiedKek.ok
      ? ""
      : `expected valid container KEK state: ${verifiedKek.error.message}`,
  );

  await storeVerifiedAccessManifest({ verifiedManifest }, db);
  await storeVerifiedContainerKekState(
    {
      keyring: null,
      predecessorBridge: null,
      verifiedState: verifiedKek.value,
    },
    db,
  );
  return {
    bundle: {
      event: verifiedManifest.event as unknown as Record<string, unknown>,
      manifest: verifiedManifest.manifest as unknown as Record<string, unknown>,
      manifestHash: verifiedManifest.manifestHash,
      state: verifiedManifest.state as unknown as Record<string, unknown>,
    },
    kekState: verifiedKek.value,
  };
}
