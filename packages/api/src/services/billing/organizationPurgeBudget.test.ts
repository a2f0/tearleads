import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  containerMetadataDocuments,
  containers,
  documents,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  insertDereferencedBlob,
  markOrganizationDueForPurge,
  registerOrganization,
} from "../../../test/helpers/organizationPurge";
import { purgeClaimedOrganizationRemoteData } from "../../workflows/billing/purge/organizationPurge";
import { claimOrganizationForPurge } from "../../workflows/billing/purge/organizationPurgeCandidates";
import { runReclaimDereferencedBlobsWorkflow } from "../../workflows/blobs/gc/reclaimDereferencedBlobs";

// Far enough ahead that wall-clock GC sweeps in other test files never select
// this file's dereferenced blobs.
const NOW = new Date("2099-08-30T12:00:00.000Z");

async function countOrganizationPurge(input: {
  readonly extraBlobs: number;
  readonly extraDocuments: number;
}) {
  const organizationId = await registerOrganization();
  const [root] = await db
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.organizationId, organizationId));
  invariant(root, "expected organization root");
  for (let index = 0; index < input.extraDocuments; index += 1) {
    const containerId = crypto.randomUUID();
    const documentId = crypto.randomUUID();
    await db.insert(containers).values({
      depth: 1,
      id: containerId,
      organizationId,
      parentId: root.id,
    });
    await db
      .insert(documents)
      .values({ id: documentId, createdByFingerprint: "purge-budget" });
    await db
      .insert(containerMetadataDocuments)
      .values({ containerId, documentId });
  }
  for (let index = 0; index < input.extraBlobs; index += 1) {
    await insertDereferencedBlob(organizationId, NOW);
  }
  await markOrganizationDueForPurge(organizationId, NOW);
  const claim = await claimOrganizationForPurge(db, organizationId, NOW);
  invariant(claim, "expected purge claim");
  const counter = { statements: 0 };
  const purged = await withDatabaseStatementCounter(counter, () =>
    purgeClaimedOrganizationRemoteData({ claim, db, now: NOW }),
  );
  invariant(purged, "expected purge to run");
  return counter.statements;
}

// The reclaim call the organization purge makes for each batch of its blobs.
async function countOrganizationBlobReclaim(blobCount: number) {
  const organizationId = await registerOrganization();
  const blobIds: string[] = [];
  for (let index = 0; index < blobCount; index += 1) {
    blobIds.push(await insertDereferencedBlob(organizationId, NOW));
  }
  const counter = { statements: 0 };
  const result = await withDatabaseStatementCounter(counter, () =>
    runReclaimDereferencedBlobsWorkflow(db, {
      blobIds,
      gracePeriodMs: 0,
      limit: blobIds.length,
      now: NOW,
    }),
  );
  expect(result.reclaimedBlobIds.toSorted()).toEqual(blobIds.toSorted());
  expect(result.revivedBlobIds).toEqual([]);
  return counter.statements;
}

async function expectConstantPurgeStatementBudget(input: {
  readonly dimension: "extraBlobs" | "extraDocuments";
  readonly maxStatements: number;
}): Promise<void> {
  const countsFor = (count: number) =>
    countOrganizationPurge({
      extraBlobs: input.dimension === "extraBlobs" ? count : 0,
      extraDocuments: input.dimension === "extraDocuments" ? count : 0,
    });
  const one = await countsFor(1);
  const three = await countsFor(3);
  expect(three).toBe(one);
  expect(one).toBeLessThanOrEqual(input.maxStatements);
}

test("organization purge statements do not grow with its documents", async () => {
  // Budget: the highest count across PGlite and PostgreSQL, which counts the
  // transaction's BEGIN and COMMIT. Adding `blob_deletion_document_provenance`
  // cleanup in document purge and after org-purge blob locks brings it to
  // 71 / 73 (from 69 / 71, and 67 / 69 before carried rekey stages).
  await expectConstantPurgeStatementBudget({
    dimension: "extraDocuments",
    maxStatements: 73,
  });
});

test("organization purge statements do not grow with its blobs", async () => {
  // Budget: PGlite / PostgreSQL. Adding `blob_deletion_document_provenance`
  // cleanup in document purge and after org-purge blob locks brings it to
  // 73 / 75 (from 71 / 73, and 69 / 71 before carried rekey stages).
  await expectConstantPurgeStatementBudget({
    dimension: "extraBlobs",
    maxStatements: 75,
  });
});

test("organization blob reclaim statements do not grow with its blobs", async () => {
  const one = await countOrganizationBlobReclaim(1);
  const five = await countOrganizationBlobReclaim(5);
  expect({ five, one }).toEqual({ five: one, one });
  // Budget: PGlite / PostgreSQL, two candidate selects plus one transaction
  // per chunk of up to 500 blobs (PostgreSQL counts its BEGIN and COMMIT).
  // Recording `blob_deletion_document_provenance` before pruning adds one
  // statement per chunk: 12 / 14 (from 11 / 13).
  expect(one).toBeLessThanOrEqual(14);
});
