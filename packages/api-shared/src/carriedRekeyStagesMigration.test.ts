import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle as postgresDrizzle } from "drizzle-orm/pglite";
import { migrate as migratePostgres } from "drizzle-orm/pglite/migrator";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
} from "./schema/carriedRekeyStages";

const ORG_ID = "10000000-0000-4000-8000-000000000001";
const OWNER_ID = "10000000-0000-4000-8000-000000000002";
const ROOT_ID = "10000000-0000-4000-8000-000000000003";
const PRINCIPAL_ID = "10000000-0000-4000-8000-000000000004";
const CHILD_A = "10000000-0000-4000-8000-000000000005";
const CHILD_B = "10000000-0000-4000-8000-000000000006";

async function expectConstraintFailure(
  operation: Promise<unknown>,
  constraintName: string,
): Promise<void> {
  try {
    await operation;
  } catch (error: unknown) {
    const cause = error instanceof Error ? error.cause : undefined;
    const combined = `${String(error)} ${String(cause)}`;
    expect(combined).toContain(constraintName);
    return;
  }
  throw new Error(`Expected constraint failure ${constraintName}`);
}

test("carried_rekey_stages migration enforces target checks, seq uniqueness, bounds, and cascade delete", async () => {
  const client = new PGlite();
  try {
    const db = postgresDrizzle(client);
    await migratePostgres(db, {
      migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    });

    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const [rotationStage] = await db
      .insert(carriedRekeyStages)
      .values({
        expectedContainerIds: [CHILD_A, CHILD_B],
        expiresAt,
        organizationId: ORG_ID,
        ownerUserId: OWNER_ID,
        targetContainerId: ROOT_ID,
        targetKind: "container_rotation",
      })
      .returning();
    expect(rotationStage).toBeDefined();
    const stageId = rotationStage?.id ?? "";

    const [policyStage] = await db
      .insert(carriedRekeyStages)
      .values({
        expectedContainerIds: [CHILD_A],
        expiresAt,
        organizationId: ORG_ID,
        ownerUserId: OWNER_ID,
        targetKind: "principal_policy",
        targetPrincipalId: PRINCIPAL_ID,
      })
      .returning();
    expect(policyStage?.targetPrincipalId).toBe(PRINCIPAL_ID);

    // Mismatched targetKind / target columns fail the DB check constraint.
    await expectConstraintFailure(
      db.insert(carriedRekeyStages).values({
        expectedContainerIds: [CHILD_A],
        expiresAt,
        organizationId: ORG_ID,
        ownerUserId: OWNER_ID,
        targetKind: "container_rotation",
      }),
      "carried_rekey_stages_target_kind_check",
    );

    await expectConstraintFailure(
      db.insert(carriedRekeyStages).values({
        expectedContainerIds: [CHILD_A],
        expiresAt,
        organizationId: ORG_ID,
        ownerUserId: OWNER_ID,
        targetContainerId: ROOT_ID,
        targetKind: "container_rotation",
        targetPrincipalId: PRINCIPAL_ID,
      }),
      "carried_rekey_stages_target_kind_check",
    );

    // Empty expectedContainerIds fails the DB check constraint.
    await expectConstraintFailure(
      db.insert(carriedRekeyStages).values({
        expectedContainerIds: [],
        expiresAt,
        organizationId: ORG_ID,
        ownerUserId: OWNER_ID,
        targetContainerId: ROOT_ID,
        targetKind: "container_rotation",
      }),
      "carried_rekey_stages_expected_ids_check",
    );

    // Valid staged entries insert and support parent-first ordering.
    await db.insert(carriedRekeyStageEntries).values([
      {
        containerId: CHILD_A,
        expectedPreviousManifestHash: "a".repeat(64),
        mutationRequest: { event: { eventType: "container.rekey" } },
        referencedDeviceHeads: [],
        referencedPolicyRefs: [],
        seqIndex: 0,
        stageId,
      },
      {
        containerId: CHILD_B,
        expectedPreviousManifestHash: "b".repeat(64),
        mutationRequest: { event: { eventType: "container.rekey" } },
        referencedDeviceHeads: [],
        referencedPolicyRefs: [],
        seqIndex: 1,
        stageId,
      },
    ]);

    // Duplicate seqIndex within a stage is rejected.
    await expectConstraintFailure(
      db.insert(carriedRekeyStageEntries).values({
        containerId: ROOT_ID,
        expectedPreviousManifestHash: "c".repeat(64),
        mutationRequest: { event: { eventType: "container.rekey" } },
        referencedDeviceHeads: [],
        referencedPolicyRefs: [],
        seqIndex: 0,
        stageId,
      }),
      "carried_rekey_stage_entries_stage_seq_idx",
    );

    // Out-of-range seqIndex is rejected.
    await expectConstraintFailure(
      db.insert(carriedRekeyStageEntries).values({
        containerId: ROOT_ID,
        expectedPreviousManifestHash: "c".repeat(64),
        mutationRequest: { event: { eventType: "container.rekey" } },
        referencedDeviceHeads: [],
        referencedPolicyRefs: [],
        seqIndex: 1024,
        stageId,
      }),
      "carried_rekey_stage_entries_seq_index_range",
    );

    // Deleting the parent stage row cascades to all entries atomically.
    await db
      .delete(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, stageId));
    const remaining = await db
      .select()
      .from(carriedRekeyStageEntries)
      .where(eq(carriedRekeyStageEntries.stageId, stageId));
    expect(remaining).toHaveLength(0);
  } finally {
    await client.close();
  }
});
