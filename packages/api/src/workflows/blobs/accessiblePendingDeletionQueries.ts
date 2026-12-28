import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  attachmentBindings,
  blobAuditObjects,
  blobDeletionDocumentProvenance,
  blobs,
  containers,
  documents,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { uuidValue, wallClockNowExpression } from "../../utils/postgresSql";
import { discoveryGrantSubjects } from "../containers/containerDiscoveryAccess";
import { DEFAULT_BLOB_GC_GRACE_PERIOD_MS } from "./gc/gracePeriod";
import type { PendingBlobDeletionRow } from "./pendingDeletions";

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
  dereferencedAt: z.string().nullable(),
  reclaimAttemptedAt: z.string().nullable(),
  prunedAt: z.string().nullable(),
  objectDeleteAttemptedAt: z.string().nullable(),
  status: z.enum(["grace-period", "eligible", "deletion-pending"]),
});

const candidateBindingRowSchema = z.object({
  blobId: z.string(),
  documentId: z.string(),
});

export interface AccessiblePendingQueryScope {
  readonly organizationId: string;
  readonly rosterProfileSystemSlot: string;
  readonly userId: string;
}

function parseOptionalUtcTimestamp(value: string | null): Date | null {
  if (value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid pending blob timestamp");
  }
  return date;
}

function parseCandidateBlobRow(raw: unknown): PendingBlobDeletionRow {
  const parsed = candidateBlobRowSchema.parse(raw);
  return {
    blobId: parsed.blobId,
    organizationId: parsed.organizationId,
    byteLength: parsed.byteLength,
    dereferencedAt: parseOptionalUtcTimestamp(parsed.dereferencedAt),
    reclaimAttemptedAt: parseOptionalUtcTimestamp(parsed.reclaimAttemptedAt),
    prunedAt: parseOptionalUtcTimestamp(parsed.prunedAt),
    objectDeleteAttemptedAt: parseOptionalUtcTimestamp(
      parsed.objectDeleteAttemptedAt,
    ),
    status: parsed.status,
  };
}

function discoverableContainersCte(organizationId: string): SQL {
  const orgId = uuidValue(organizationId);
  return sql`direct_container_grants as (
      select
        c.id as container_id,
        bool_or(g.access_level = 'admin') as has_admin
      from ${containers} c
      inner join ${accessManifestHeads} head
        on head.object_kind = 'container'
        and head.object_id = c.id
        and head.organization_id = ${orgId}
      inner join ${accessManifestContainerGrantProjection} g
        on g.manifest_hash = head.manifest_hash
      inner join grant_subjects subject
        on subject.principal_type = g.subject_type
        and subject.principal_id = g.subject_id
      where c.organization_id = ${orgId}
      group by c.id
    ),
    accessible_container_tree as (
      select
        c.id as container_id,
        c.system_slot,
        dcg.has_admin
      from direct_container_grants dcg
      inner join ${containers} c
        on c.id = dcg.container_id
        and c.organization_id = ${orgId}
      union
      select
        child.id as container_id,
        child.system_slot,
        act.has_admin
      from accessible_container_tree act
      inner join ${containers} child
        on child.parent_id = act.container_id
        and child.organization_id = ${orgId}
    ),
    discoverable_containers as (
      select
        container_id,
        system_slot,
        bool_or(has_admin) as has_admin
      from accessible_container_tree
      group by container_id, system_slot
    )`;
}

function accessibleSourceRowsSql(
  scope: AccessiblePendingQueryScope,
  source: {
    readonly documentId: SQL;
    readonly from: SQL;
    readonly where: SQL;
  },
): SQL {
  const orgId = uuidValue(scope.organizationId);
  return sql`
    ${source.from}
    inner join ${documents} d on d.id = ${source.documentId}
    inner join ${accessManifestHeads} doc_head
      on doc_head.object_kind = 'document'
      and doc_head.object_id = ${source.documentId}
      and doc_head.organization_id = ${orgId}
    inner join ${accessManifestDocumentLinkProjection} dlp
      on dlp.manifest_hash = doc_head.manifest_hash
      and dlp.document_id = ${source.documentId}
    inner join discoverable_containers dc
      on dc.container_id = dlp.container_id
    where ${source.where}
      and (
        not exists (
          select 1
          from ${organizationRosterEntries} ore
          where ore.organization_id = ${orgId}
            and ore.profile_document_id = ${source.documentId}
            and ore.user_id <> ${uuidValue(scope.userId)}
        )
        or (
          dc.system_slot = ${scope.rosterProfileSystemSlot}
          and dc.has_admin
        )
      )
  `;
}

function noActiveBindingSql(blobIdColumn: SQL): SQL {
  return sql`not exists (
    select 1
    from ${attachmentBindings} active_ab
    where active_ab.blob_id = ${blobIdColumn}
      and active_ab.detached_at is null
  )`;
}

function liveCandidateBranchSql(
  scope: AccessiblePendingQueryScope,
  afterId: string | undefined,
  batchSize: number,
): SQL {
  return sql`
    select
      bao.blob_id as "blobId",
      bao.organization_id as "organizationId",
      bao.byte_length as "byteLength",
      to_char(b.dereferenced_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "dereferencedAt",
      to_char(b.reclaim_attempted_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "reclaimAttemptedAt",
      null::text as "prunedAt",
      null::text as "objectDeleteAttemptedAt",
      case
        when b.dereferenced_at + ${DEFAULT_BLOB_GC_GRACE_PERIOD_MS} * interval '1 millisecond' <= ${wallClockNowExpression()}
          then 'eligible'
        else 'grace-period'
      end as "status"
    from ${blobs} b
    inner join ${blobAuditObjects} bao on bao.blob_id = b.id
    where bao.organization_id = ${uuidValue(scope.organizationId)}
      ${afterId === undefined ? sql`` : sql`and b.id > ${uuidValue(afterId)}`}
      and b.dereferenced_at is not null
      and bao.pruned_at is null
      and bao.object_deleted_at is null
      and ${noActiveBindingSql(sql`b.id`)}
      and exists (
        select 1
        ${accessibleSourceRowsSql(scope, {
          documentId: sql`detached_ab.document_id`,
          from: sql`from ${attachmentBindings} detached_ab`,
          where: sql`detached_ab.blob_id = b.id and detached_ab.detached_at is not null`,
        })}
      )
    order by b.id asc
    limit ${batchSize}
  `;
}

function prunedCandidateBranchSql(
  scope: AccessiblePendingQueryScope,
  afterId: string | undefined,
  batchSize: number,
): SQL {
  const orgId = uuidValue(scope.organizationId);
  return sql`
    select
      bao.blob_id as "blobId",
      bao.organization_id as "organizationId",
      bao.byte_length as "byteLength",
      null::text as "dereferencedAt",
      null::text as "reclaimAttemptedAt",
      to_char(bao.pruned_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "prunedAt",
      to_char(bao.object_delete_attempted_at, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "objectDeleteAttemptedAt",
      'deletion-pending' as "status"
    from ${blobAuditObjects} bao
    left join ${blobs} b on b.id = bao.blob_id
    where bao.organization_id = ${orgId}
      ${afterId === undefined ? sql`` : sql`and bao.blob_id > ${uuidValue(afterId)}`}
      and b.id is null
      and bao.pruned_at is not null
      and bao.object_deleted_at is null
      and bao.live_storage_key is not null
      and ${noActiveBindingSql(sql`bao.blob_id`)}
      and exists (
        select 1
        ${accessibleSourceRowsSql(scope, {
          documentId: sql`prov.document_id`,
          from: sql`from ${blobDeletionDocumentProvenance} prov`,
          where: sql`prov.organization_id = ${orgId} and prov.blob_id = bao.blob_id`,
        })}
      )
    order by bao.blob_id asc
    limit ${batchSize}
  `;
}

export async function queryCandidatePendingBlobs(input: {
  readonly afterId: string | undefined;
  readonly batchSize: number;
  readonly executor: DatabaseSession;
  readonly scope: AccessiblePendingQueryScope;
}): Promise<PendingBlobDeletionRow[]> {
  const result = await input.executor.execute(sql`
    with recursive
      ${discoveryGrantSubjects(input.scope.userId)},
      ${discoverableContainersCte(input.scope.organizationId)}
    select *
    from (
      (${liveCandidateBranchSql(input.scope, input.afterId, input.batchSize)})
      union all
      (${prunedCandidateBranchSql(input.scope, input.afterId, input.batchSize)})
    ) candidates
    order by candidates."blobId" asc
    limit ${input.batchSize}
  `);
  return result.rows.map(parseCandidateBlobRow);
}

function uuidListSql(ids: readonly string[]): SQL {
  return sql.join(
    ids.map((id) => uuidValue(id)),
    sql`, `,
  );
}

export async function queryCandidateProvenanceDocuments(input: {
  readonly candidates: readonly PendingBlobDeletionRow[];
  readonly executor: DatabaseSession;
  readonly scope: AccessiblePendingQueryScope;
}): Promise<Map<string, string[]>> {
  const byBlobId = new Map<string, string[]>();
  const liveBlobIds: string[] = [];
  const prunedBlobIds: string[] = [];
  for (const candidate of input.candidates) {
    if (candidate.status === "deletion-pending") {
      prunedBlobIds.push(candidate.blobId);
    } else {
      liveBlobIds.push(candidate.blobId);
    }
  }
  const arms: SQL[] = [];
  if (liveBlobIds.length > 0) {
    arms.push(sql`
      select distinct detached_ab.blob_id as "blobId", detached_ab.document_id as "documentId"
      ${accessibleSourceRowsSql(input.scope, {
        documentId: sql`detached_ab.document_id`,
        from: sql`from ${attachmentBindings} detached_ab`,
        where: sql`detached_ab.blob_id in (${uuidListSql(liveBlobIds)}) and detached_ab.detached_at is not null`,
      })}
    `);
  }
  if (prunedBlobIds.length > 0) {
    arms.push(sql`
      select distinct prov.blob_id as "blobId", prov.document_id as "documentId"
      ${accessibleSourceRowsSql(input.scope, {
        documentId: sql`prov.document_id`,
        from: sql`from ${blobDeletionDocumentProvenance} prov`,
        where: sql`prov.organization_id = ${uuidValue(input.scope.organizationId)} and prov.blob_id in (${uuidListSql(prunedBlobIds)})`,
      })}
    `);
  }
  if (arms.length === 0) return byBlobId;
  const result = await input.executor.execute(sql`
    with recursive
      ${discoveryGrantSubjects(input.scope.userId)},
      ${discoverableContainersCte(input.scope.organizationId)}
    ${sql.join(arms, sql` union `)}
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
