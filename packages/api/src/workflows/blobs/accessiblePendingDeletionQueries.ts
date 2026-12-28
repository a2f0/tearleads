import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  attachmentBindings,
  blobAuditObjects,
  blobs,
  containers,
  documents,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import type { PendingBlobDeletion } from "@tearleads/validators/response";
import { and, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { uuidValue, wallClockNowExpression } from "../../utils/postgresSql";
import {
  containerHasDiscoveryAccess,
  discoveryGrantSubjects,
} from "../containers/containerDiscoveryAccess";
import { DEFAULT_BLOB_GC_GRACE_PERIOD_MS } from "./gc/gracePeriod";

const candidateBlobRowSchema = z.object({
  blobId: z.string(),
  organizationId: z.string(),
  byteLength: z.coerce
    .bigint()
    .refine(
      (value) => value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER),
      "Pending blob byteLength out of safe integer range",
    )
    .transform(Number),
  dereferencedAt: z.string(),
  reclaimAttemptedAt: z.string().nullable(),
  status: z.enum(["grace-period", "eligible"]),
});

const candidateBindingRowSchema = z.object({
  blobId: z.string(),
  documentId: z.string(),
});

export interface CandidateBlobRow {
  readonly blobId: string;
  readonly organizationId: string;
  readonly byteLength: number;
  readonly dereferencedAt: Date;
  readonly reclaimAttemptedAt: Date | null;
  readonly status: "grace-period" | "eligible";
}

function parseUtcTimestamp(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid pending blob timestamp");
  }
  return date;
}

function parseCandidateBlobRow(raw: unknown): CandidateBlobRow {
  const parsed = candidateBlobRowSchema.parse(raw);
  return {
    blobId: parsed.blobId,
    organizationId: parsed.organizationId,
    byteLength: parsed.byteLength,
    dereferencedAt: parseUtcTimestamp(parsed.dereferencedAt),
    reclaimAttemptedAt:
      parsed.reclaimAttemptedAt === null
        ? null
        : parseUtcTimestamp(parsed.reclaimAttemptedAt),
    status: parsed.status,
  };
}

export function toPendingBlobDeletion(
  row: CandidateBlobRow,
): PendingBlobDeletion {
  return {
    blobId: row.blobId,
    organizationId: row.organizationId,
    byteLength: row.byteLength,
    status: row.status,
    dereferencedAt: row.dereferencedAt.toISOString(),
    eligibleAfter: new Date(
      row.dereferencedAt.getTime() + DEFAULT_BLOB_GC_GRACE_PERIOD_MS,
    ).toISOString(),
    reclaimAttemptedAt: row.reclaimAttemptedAt?.toISOString() ?? null,
    prunedAt: null,
    objectDeleteAttemptedAt: null,
  };
}

function accessibleDetachedBindingSourceSql(input: {
  readonly blobFilter: SQL;
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
  readonly userId: string;
}): SQL {
  return sql`
    from ${attachmentBindings} detached_ab
    inner join ${documents} d on d.id = detached_ab.document_id
    inner join ${accessManifestHeads} doc_head
      on doc_head.object_kind = 'document'
      and doc_head.object_id = detached_ab.document_id
      and doc_head.organization_id = ${uuidValue(input.organizationId)}
    inner join ${accessManifestDocumentLinkProjection} dlp
      on dlp.manifest_hash = doc_head.manifest_hash
      and dlp.document_id = detached_ab.document_id
    inner join ${containers} c
      on c.id = dlp.container_id
      and c.organization_id = ${uuidValue(input.organizationId)}
    where ${input.blobFilter}
      and detached_ab.detached_at is not null
      and ${containerHasDiscoveryAccess(sql`c.id`)}
      and (
        not exists (
          select 1
          from ${organizationRosterEntries} ore
          where ore.organization_id = ${uuidValue(input.organizationId)}
            and ore.profile_document_id = detached_ab.document_id
            and ore.user_id <> ${uuidValue(input.userId)}
        )
        or (
          c.system_slot = ${input.rosterProfileSystemSlot}
          and ${containerHasDiscoveryAccess(sql`c.id`, {
            minimumAccessLevel: "admin",
          })}
        )
      )
  `;
}

export async function queryCandidatePendingBlobs(input: {
  readonly afterId: string | undefined;
  readonly batchSize: number;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
  readonly userId: string;
}): Promise<CandidateBlobRow[]> {
  const result = await input.executor.execute(sql`
    with ${discoveryGrantSubjects(input.userId)}
    select
      bao.blob_id as "blobId",
      bao.organization_id as "organizationId",
      bao.byte_length as "byteLength",
      to_char(b.dereferenced_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "dereferencedAt",
      to_char(b.reclaim_attempted_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "reclaimAttemptedAt",
      case
        when b.dereferenced_at + ${DEFAULT_BLOB_GC_GRACE_PERIOD_MS} * interval '1 millisecond' <= ${wallClockNowExpression()}
          then 'eligible'
        else 'grace-period'
      end as "status"
    from ${blobs} b
    inner join ${blobAuditObjects} bao on bao.blob_id = b.id
    where bao.organization_id = ${uuidValue(input.organizationId)}
      ${input.afterId === undefined ? sql`` : sql`and b.id > ${uuidValue(input.afterId)}`}
      and b.dereferenced_at is not null
      and bao.pruned_at is null
      and bao.object_deleted_at is null
      and not exists (
        select 1
        from ${attachmentBindings} active_ab
        where active_ab.blob_id = b.id
          and active_ab.detached_at is null
      )
      and exists (
        select 1
        ${accessibleDetachedBindingSourceSql({
          blobFilter: sql`detached_ab.blob_id = b.id`,
          organizationId: input.organizationId,
          rosterProfileSystemSlot: input.rosterProfileSystemSlot,
          userId: input.userId,
        })}
      )
    order by b.id asc
    limit ${input.batchSize}
  `);
  return result.rows.map(parseCandidateBlobRow);
}

export async function queryCandidateDetachedBindings(input: {
  readonly blobIds: readonly string[];
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
  readonly userId: string;
}): Promise<Map<string, string[]>> {
  const byBlobId = new Map<string, string[]>();
  if (input.blobIds.length === 0) return byBlobId;
  const result = await input.executor.execute(sql`
    with ${discoveryGrantSubjects(input.userId)}
    select distinct
      detached_ab.blob_id as "blobId",
      detached_ab.document_id as "documentId"
    ${accessibleDetachedBindingSourceSql({
      blobFilter: sql`detached_ab.blob_id in (${sql.join(
        input.blobIds.map((blobId) => uuidValue(blobId)),
        sql`, `,
      )})`,
      organizationId: input.organizationId,
      rosterProfileSystemSlot: input.rosterProfileSystemSlot,
      userId: input.userId,
    })}
  `);
  for (const raw of result.rows) {
    const row = candidateBindingRowSchema.parse(raw);
    const list = byBlobId.get(row.blobId) ?? [];
    list.push(row.documentId);
    byBlobId.set(row.blobId, list);
  }
  return byBlobId;
}

export async function loadForeignRosterProfileDocumentIds(input: {
  readonly documentIds: readonly string[];
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<Set<string>> {
  if (input.documentIds.length === 0) return new Set();
  const rows = await input.executor
    .select({
      profileDocumentId: organizationRosterEntries.profileDocumentId,
      userId: organizationRosterEntries.userId,
    })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, input.organizationId),
        isNotNull(organizationRosterEntries.profileDocumentId),
        inArray(organizationRosterEntries.profileDocumentId, [
          ...input.documentIds,
        ]),
      ),
    );
  const foreignDocumentIds = new Set<string>();
  for (const row of rows) {
    if (row.profileDocumentId !== null && row.userId !== input.userId) {
      foreignDocumentIds.add(row.profileDocumentId);
    }
  }
  return foreignDocumentIds;
}
