import { toFingerprint } from "@tearleads/crypto";
import {
  completeServedAccessManifestBundle,
  isServedAccessManifestBundleWireResponse,
} from "@tearleads/validators/util";
import { and, eq, inArray } from "drizzle-orm";
import { verifiedAccessManifestBundles } from "../../sqlite/schema/verifiedManifestBundleSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../sqlite/sqlSchema";

export interface VerifiedStoredContainerCreate {
  readonly containerId: string;
  readonly createSignerUserId: string;
  readonly manifestHash: string;
  readonly metadataDocumentId: string;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly systemSlot: string | null;
}

function isMissingVerifiedBundleTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("no such table: verified_access_manifest_bundles");
}

function readSignerUserId(eventRecord: unknown): string | null {
  if (typeof eventRecord !== "object" || eventRecord === null) return null;
  const eventType = Reflect.get(eventRecord, "eventType");
  const objectKind = Reflect.get(eventRecord, "objectKind");
  const signerUserId = Reflect.get(eventRecord, "signerUserId");
  if (
    eventType !== "container.create" ||
    objectKind !== "container" ||
    typeof signerUserId !== "string" ||
    signerUserId.length === 0
  ) {
    return null;
  }
  return signerUserId;
}

function readCreateStateFields(stateRecord: unknown): {
  readonly containerId: string;
  readonly metadataDocumentId: string;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly systemSlot: string | null;
} | null {
  if (typeof stateRecord !== "object" || stateRecord === null) return null;
  const epoch = Reflect.get(stateRecord, "epoch");
  const containerId = Reflect.get(stateRecord, "containerId");
  const organizationId = Reflect.get(stateRecord, "organizationId");
  const metadataDocumentId = Reflect.get(stateRecord, "metadataDocumentId");
  const parentContainerId = Reflect.get(stateRecord, "parentContainerId");
  const systemSlot = Reflect.get(stateRecord, "systemSlot");
  if (
    epoch !== 1 ||
    typeof containerId !== "string" ||
    containerId.length === 0 ||
    typeof organizationId !== "string" ||
    organizationId.length === 0 ||
    typeof metadataDocumentId !== "string" ||
    metadataDocumentId.length === 0 ||
    (parentContainerId !== null && typeof parentContainerId !== "string") ||
    (systemSlot !== null && typeof systemSlot !== "string")
  ) {
    return null;
  }
  return {
    containerId,
    metadataDocumentId,
    organizationId,
    parentId: parentContainerId,
    systemSlot,
  };
}

async function parseVerifiedCreateRow(row: {
  readonly bundleDigest: string;
  readonly bundleJson: string;
  readonly manifestHash: string;
  readonly objectId: string;
  readonly organizationId: string;
}): Promise<VerifiedStoredContainerCreate | null> {
  const digest = await toFingerprint(new TextEncoder().encode(row.bundleJson));
  if (digest !== row.bundleDigest) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.bundleJson);
  } catch {
    return null;
  }
  if (!isServedAccessManifestBundleWireResponse(parsed)) return null;
  if (parsed.manifestHash !== row.manifestHash) return null;
  const completed = completeServedAccessManifestBundle(parsed);
  const signerUserId = readSignerUserId(completed.event.event);
  if (!signerUserId) return null;
  const eventObjectId = Reflect.get(completed.event.event, "objectId");
  const eventOrganizationId = Reflect.get(
    completed.event.event,
    "organizationId",
  );
  if (
    eventObjectId !== row.objectId ||
    eventOrganizationId !== row.organizationId
  ) {
    return null;
  }
  const state = readCreateStateFields(completed.state);
  if (
    !state ||
    state.containerId !== row.objectId ||
    state.organizationId !== row.organizationId
  ) {
    return null;
  }
  return {
    ...state,
    createSignerUserId: signerUserId,
    manifestHash: completed.manifestHash,
  };
}

/**
 * Loads locally persisted epoch-1 `container.create` bundles whose SHA-256
 * digest matches their stored row. Only bundles that previously passed full
 * cryptographic projection verification or local authoring acknowledgement are
 * written to `verified_access_manifest_bundles`.
 */
export async function loadVerifiedContainerCreateBundles(
  execSql: ExecSql,
  containerIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, VerifiedStoredContainerCreate>> {
  const uniqueIds = [...new Set(containerIds)].filter((id) => id.length > 0);
  if (uniqueIds.length === 0) return new Map();

  let rows: ReadonlyArray<{
    readonly bundleDigest: string;
    readonly bundleJson: string;
    readonly manifestHash: string;
    readonly objectId: string;
    readonly organizationId: string;
  }>;
  try {
    const { db } = getClientSQLitePersistenceRuntime(execSql);
    rows = await db
      .select({
        bundleDigest: verifiedAccessManifestBundles.bundleDigest,
        bundleJson: verifiedAccessManifestBundles.bundleJson,
        manifestHash: verifiedAccessManifestBundles.manifestHash,
        objectId: verifiedAccessManifestBundles.objectId,
        organizationId: verifiedAccessManifestBundles.organizationId,
      })
      .from(verifiedAccessManifestBundles)
      .where(
        and(
          eq(verifiedAccessManifestBundles.objectKind, "container"),
          eq(verifiedAccessManifestBundles.epoch, 1),
          inArray(verifiedAccessManifestBundles.objectId, uniqueIds),
        ),
      );
  } catch (error) {
    if (isMissingVerifiedBundleTableError(error)) return new Map();
    throw error;
  }

  const byKey = new Map<string, VerifiedStoredContainerCreate>();
  for (const row of rows) {
    const entry = await parseVerifiedCreateRow(row);
    if (!entry) continue;
    byKey.set(`${entry.organizationId}:${entry.containerId}`, entry);
  }
  return byKey;
}
