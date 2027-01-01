import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestPrincipalHeadProjection,
  type accessManifests,
} from "@tearleads/api-shared/schema";
import type {
  AnyVerifiedAccessManifest,
  ContainerAccessManifestState,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  containerManifestState,
  documentLinkSetState,
  isContainerDirectGrant,
  isReferencedPrincipalHead,
  readJsonArray,
} from "./accessManifestJson";

type ManifestProjectionTable =
  | typeof accessManifestPrincipalHeadProjection
  | typeof accessManifestContainerGrantProjection
  | typeof accessManifestDocumentLinkProjection;

async function deleteProjectionForManifestHash(
  table: ManifestProjectionTable,
  manifestHash: string,
  executor: DatabaseSession,
): Promise<void> {
  await executor.delete(table).where(eq(table.manifestHash, manifestHash));
}

async function insertContainerGrantProjectionRows(
  manifestHash: string,
  containerId: string,
  directGrants: readonly ContainerAccessManifestState["directGrants"][number][],
  executor: DatabaseSession,
): Promise<void> {
  if (directGrants.length === 0) {
    return;
  }

  await executor.insert(accessManifestContainerGrantProjection).values(
    directGrants.map(({ accessLevel, subjectType, subjectId }) => ({
      manifestHash,
      containerId,
      accessLevel,
      subjectType,
      subjectId,
    })),
  );
}

/**
 * Derived projection rows for an access manifest. They are cache only: every
 * reader verifies the signed manifest before trusting a projected row.
 */

export async function regenerateAccessManifestPrincipalProjection(
  manifest: typeof accessManifests.$inferSelect,
  executor: DatabaseSession,
): Promise<void> {
  await deleteProjectionForManifestHash(
    accessManifestPrincipalHeadProjection,
    manifest.manifestHash,
    executor,
  );
  await insertAccessManifestPrincipalProjection(manifest, executor);
}

export async function insertAccessManifestPrincipalProjection(
  manifest: typeof accessManifests.$inferSelect,
  executor: DatabaseSession,
): Promise<void> {
  const referencedPrincipalHeads = readJsonArray<ReferencedPrincipalHead>(
    manifest.referencedPrincipalHeads,
    "access manifest principal projection source",
    isReferencedPrincipalHead,
  );

  if (referencedPrincipalHeads.length === 0) {
    return;
  }
  // Document manifests always commit to an empty head list, so document purge
  // never deletes projection rows by document; refuse a row it would orphan.
  if (manifest.objectKind === "document") {
    throw new Error(
      "Document access manifests cannot reference principal heads",
    );
  }

  const { manifestHash, objectKind, objectId } = manifest;
  await executor.insert(accessManifestPrincipalHeadProjection).values(
    referencedPrincipalHeads.map(
      ({
        principalType,
        principalId,
        version,
        keyEpoch,
        stateHash,
        keyFingerprint,
      }) => ({
        manifestHash,
        objectKind,
        objectId,
        principalType,
        principalId,
        version,
        keyEpoch,
        stateHash,
        keyFingerprint,
      }),
    ),
  );
}

/** A stored state's grant list, if it has one; read by the check below. */
const storedDirectGrantsStateSchema = z.object({ directGrants: z.unknown() });

export async function regenerateAccessManifestContainerGrantProjection(
  manifest: typeof accessManifests.$inferSelect,
  executor: DatabaseSession,
): Promise<void> {
  await deleteProjectionForManifestHash(
    accessManifestContainerGrantProjection,
    manifest.manifestHash,
    executor,
  );

  if (manifest.objectKind !== "container") {
    return;
  }

  const state = storedDirectGrantsStateSchema.safeParse(manifest.state);
  const directGrantValue = state.success ? state.data.directGrants : undefined;
  if (directGrantValue === undefined) {
    return;
  }
  const directGrants = readJsonArray<
    ContainerAccessManifestState["directGrants"][number]
  >(
    directGrantValue,
    "access manifest container grant projection source",
    isContainerDirectGrant,
  );

  await insertContainerGrantProjectionRows(
    manifest.manifestHash,
    manifest.objectId,
    directGrants,
    executor,
  );
}

export async function replaceAccessManifestDocumentLinkProjection(
  verifiedManifest: AnyVerifiedAccessManifest,
  executor: DatabaseSession,
  freshManifest: boolean,
): Promise<void> {
  const state = documentLinkSetState(verifiedManifest);
  if (!state) {
    return;
  }

  if (!freshManifest) {
    await deleteProjectionForManifestHash(
      accessManifestDocumentLinkProjection,
      verifiedManifest.manifestHash,
      executor,
    );
  }

  if (state.linkedContainerIds.length === 0) {
    return;
  }

  await executor.insert(accessManifestDocumentLinkProjection).values(
    state.linkedContainerIds.map((containerId) => ({
      manifestHash: verifiedManifest.manifestHash,
      documentId: state.documentId,
      containerId,
    })),
  );
}

export async function replaceAccessManifestContainerGrantProjection(
  verifiedManifest: AnyVerifiedAccessManifest,
  executor: DatabaseSession,
  freshManifest: boolean,
): Promise<void> {
  const state = containerManifestState(verifiedManifest);
  if (!state) {
    return;
  }

  if (!freshManifest) {
    await deleteProjectionForManifestHash(
      accessManifestContainerGrantProjection,
      verifiedManifest.manifestHash,
      executor,
    );
  }

  await insertContainerGrantProjectionRows(
    verifiedManifest.manifestHash,
    state.containerId,
    state.directGrants,
    executor,
  );
}
