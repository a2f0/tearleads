import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import {
  type ContainerCreateAccessEventBody,
  compareCanonicalStrings,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import type { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { storeVerifiedAccessManifest } from "../../../src/access/write/accessManifestStore";
import {
  asVerifiedContainerManifest,
  createManifestBundle,
  signAccessEventForTest,
} from "./containerEventWire";

const SIGNED_AT = "2026-05-05T00:00:00.000Z";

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
  const containerKeyPublicKey =
    containerWrappingPublicKeyForTest(containerKeyEpochId);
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
    containerKeyPublicKey,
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
  const verifiedEvent = await signAccessEventForTest({
    body,
    dependencyManifestHashes: input.dependencyManifestHashes,
    objectId: input.childContainerId,
    objectKind: "container",
    organizationId: input.organizationId,
    previousManifestHash: null,
    signedAt: SIGNED_AT,
    signer: input.owner,
    signerDeviceId: `signing-key:${input.owner.fingerprint}`,
  });
  invariant(verifiedEvent.ok, "expected valid signed child container event");
  const bundle = await createManifestBundle(
    {
      containerKeyPublicKey,
      systemSlot: input.systemSlot ?? null,
      version: 1,
      containerId: input.childContainerId,
      organizationId: input.organizationId,
      epoch: 1,
      previousManifestHash: null,
      eventHash: verifiedEvent.value.eventHash,
      parentContainerId: input.parentContainerId,
      parentManifestHash: input.parentManifestHash,
      metadataDocumentId: input.metadataDocumentId,
      containerKeyEpochId,
      directGrants,
      referencedPrincipalHeads,
      referencedUserDeviceHeads,
    },
    verifiedEvent.value,
  );

  await storeVerifiedAccessManifest(
    { verifiedManifest: asVerifiedContainerManifest(bundle) },
    db,
  );
  return bundle.manifestHash;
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
