import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  attachmentBindings,
  blobs,
  containerDocumentSyncTombstones,
  containerMetadataDocuments,
  documents,
} from "@tearleads/api-shared/schema";
import type { SyncWatermark } from "@tearleads/validators/response";
import { and, asc, eq, sql } from "drizzle-orm";
import type { ApiServiceRuntime } from "../runtime";
import { uuidWatermarkPredicate } from "./syncPaging";
import { syncTimestampExpression } from "./syncTimestamp";

export interface ContainerDocumentDiscoveryQueryInput {
  readonly containerId: string;
  readonly limit: number;
  readonly runtime: ApiServiceRuntime;
  readonly watermark: SyncWatermark | null;
}

export function currentContainerDocumentsQuery(
  input: ContainerDocumentDiscoveryQueryInput,
) {
  const baseQuery = input.runtime.db
    .select({
      discoveryOrder: sql`${documents.discoveryOrder}::text`.as(
        "discoveryOrder",
      ),
      createdAt: syncTimestampExpression(sql`${documents.createdAt}`).as(
        "createdAt",
      ),
      hasMissingBlobBytes: sql<boolean>`exists (
        select 1
        from ${attachmentBindings} ab
        inner join ${blobs} b on b.id = ab.blob_id
        where ab.document_id = ${documents.id}
          and ab.detached_at is null
          and b.bytes_missing_at is not null
      )`.as("hasMissingBlobBytes"),
      id: sql`${accessManifestHeads.objectId}`.as("id"),
      manifestHash: sql`${accessManifestHeads.manifestHash}`.as("manifestHash"),
      manifestEpoch: sql`${accessManifestHeads.epoch}`.as("manifestEpoch"),
      // Read with the row, so the count and the row's publication position
      // come from one snapshot.
      updateCount: sql`${documents.updateCount}`.as("updateCount"),
      updatedAt: syncTimestampExpression(sql`${documents.updatedAt}`).as(
        "updatedAt",
      ),
    })
    .from(accessManifestHeads)
    .innerJoin(
      accessManifestDocumentLinkProjection,
      and(
        eq(
          accessManifestDocumentLinkProjection.manifestHash,
          accessManifestHeads.manifestHash,
        ),
        eq(
          accessManifestDocumentLinkProjection.documentId,
          accessManifestHeads.objectId,
        ),
        eq(accessManifestDocumentLinkProjection.containerId, input.containerId),
      ),
    )
    .innerJoin(documents, eq(documents.id, accessManifestHeads.objectId))
    .leftJoin(
      containerMetadataDocuments,
      eq(containerMetadataDocuments.documentId, documents.id),
    );
  // `documents.id` equals `accessManifestHeads.objectId` via the inner join
  // above and matches the `ORDER BY` tie-breaker column below.
  const watermarkSql = uuidWatermarkPredicate(
    sql`${documents.discoveryOrder}`,
    sql`${documents.id}`,
    input.watermark,
  );
  // Container metadata documents sync through the container tree itself and
  // are always excluded. Both organization profiles (`Organization Metadata`)
  // and bound roster profiles (`Roster Profiles`) live in Members-granted
  // independent roots and are served through the standard container access gate.
  return baseQuery
    .where(sql`
      ${accessManifestHeads.objectKind} = ${"document"}
      and ${containerMetadataDocuments.documentId} is null
      ${watermarkSql}
    `)
    .orderBy(asc(documents.discoveryOrder), asc(documents.id))
    .limit(input.limit + 1);
}

export function documentTombstonesQuery(
  input: ContainerDocumentDiscoveryQueryInput,
) {
  const baseQuery = input.runtime.db
    .select({
      discoveryOrder:
        sql`${containerDocumentSyncTombstones.discoveryOrder}::text`.as(
          "discoveryOrder",
        ),
      id: sql`${containerDocumentSyncTombstones.documentId}`.as("id"),
      updatedAt: syncTimestampExpression(
        sql`${containerDocumentSyncTombstones.updatedAt}`,
      ).as("updatedAt"),
    })
    .from(containerDocumentSyncTombstones);
  // `documentId` matches the `ORDER BY` tie-breaker column below.
  const watermarkSql = uuidWatermarkPredicate(
    sql`${containerDocumentSyncTombstones.discoveryOrder}`,
    sql`${containerDocumentSyncTombstones.documentId}`,
    input.watermark,
  );
  const activeDocumentExclusionSql = sql`
    ${containerDocumentSyncTombstones.containerId} = ${input.containerId}
    and not exists (
      select 1 from ${accessManifestHeads} head
      join ${accessManifestDocumentLinkProjection} link on link.manifest_hash = head.manifest_hash
      where head.object_kind = 'document'
        and head.object_id = ${containerDocumentSyncTombstones.documentId}
        and link.container_id = ${containerDocumentSyncTombstones.containerId}
    )
  `;
  return baseQuery
    .where(sql`
      ${activeDocumentExclusionSql}
      ${watermarkSql}
    `)
    .orderBy(
      asc(containerDocumentSyncTombstones.discoveryOrder),
      asc(containerDocumentSyncTombstones.documentId),
    )
    .limit(input.limit + 1);
}
