import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
  organizationBilling,
} from "@tearleads/api-shared/schema";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  CarriedRekeyStageFailureResponseSchema,
} from "@tearleads/validators/response";
import {
  MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG,
  MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER,
  MAX_STAGED_CARRIED_REKEYS,
} from "@tearleads/validators/util";
import { eq } from "drizzle-orm";
import { submitDeleteAccount } from "../../../../test/helpers/auth/accountDeletionFixtures";
import {
  abandonCarriedRekeyStageRequest,
  createContainerRotationStage,
  getCarriedRekeyStageRequest,
  openContainerRotationStage,
  uploadCarriedRekeyStageChunkRequest,
} from "../../../../test/helpers/containers/carriedRekeyStages";
import { createOwnedTree } from "../../../../test/helpers/containers/ownedContainerTree";
import { sharePureApiContainer } from "../../../../test/helpers/containers/pureApiContainerOps";
import { createServiceTestRuntime } from "../../../../test/helpers/serviceRuntime";
import { runOrganizationPurgeMaintenance } from "../../../services/billing/organizationPurge";
import { cleanupExpiredCarriedRekeyStagesWorkflow } from "../../../workflows/containers/carriedRekeyStages";

test("read-only members cannot open rotation stages and one writer cannot starve another", async () => {
  const tree = await createOwnedTree(3);
  const [reader, writerA, writerB] = tree.members;
  if (!reader || !writerA || !writerB) {
    throw new Error("Expected reader and two writers");
  }
  const target = await tree.createChild(tree.rootId);
  const child = await tree.createChild(target);
  await sharePureApiContainer({
    accessLevel: "read",
    containerId: target,
    recipient: reader,
    signer: tree.owner,
  });
  await tree.share(target, writerA.userId);
  await tree.share(target, writerB.userId);

  const stageSpec = {
    expectedContainerIds: [child],
    organizationId: tree.organizationId,
    targetContainerId: target,
  };

  // Read-only member is refused 403 and consumes zero stage quota.
  const readerAttempt = await openContainerRotationStage(
    reader.token,
    stageSpec,
  );
  expect(readerAttempt.status).toBe(403);

  // Writer A opens up to the per-user cap; their next open fails 409.
  const writerAIds: string[] = [];
  for (
    let index = 0;
    index < MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER;
    index += 1
  ) {
    const stage = await createContainerRotationStage(writerA.token, stageSpec);
    writerAIds.push(stage.stageId);
  }
  const writerAOver = await openContainerRotationStage(
    writerA.token,
    stageSpec,
  );
  expect(writerAOver.status).toBe(409);
  expect(await writerAOver.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.limitReached,
    error: "Per-user active carried rekey stage limit reached",
  });

  // Owner is NOT starved by Writer A and can fill the remaining org slots.
  const remainingOrgSlots =
    MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG -
    MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_USER;
  for (let index = 0; index < remainingOrgSlots; index += 1) {
    await createContainerRotationStage(tree.owner.token, stageSpec);
  }

  // With the org cap (8) full, Writer B is refused 409 limit_reached.
  const orgFull = await openContainerRotationStage(writerB.token, stageSpec);
  expect(orgFull.status).toBe(409);
  expect(await orgFull.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.limitReached,
    error: "Organization active carried rekey stage limit reached",
  });

  // Abandoning one of Writer A's stages frees an org slot so Writer B succeeds.
  const abandonedId = writerAIds[0];
  if (!abandonedId) throw new Error("Expected opened stage id");
  const abandonRes = await abandonCarriedRekeyStageRequest(
    writerA.token,
    abandonedId,
  );
  expect(abandonRes.status).toBe(204);
  await createContainerRotationStage(writerB.token, stageSpec);
}, 180_000);

test("expiry sweep, org purge, account deletion, and DB bound parity hold", async () => {
  const tree = await createOwnedTree(0);
  const child = await tree.createChild(tree.rootId);
  const rootStageSpec = {
    expectedContainerIds: [child],
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  };
  const expiredStage = await createContainerRotationStage(
    tree.owner.token,
    rootStageSpec,
  );
  const liveStage = await createContainerRotationStage(
    tree.owner.token,
    rootStageSpec,
  );

  await db
    .update(carriedRekeyStages)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(carriedRekeyStages.id, expiredStage.stageId));
  const expiredGet = await getCarriedRekeyStageRequest(
    tree.owner.token,
    expiredStage.stageId,
  );
  expect(expiredGet.status).toBe(409);
  expect(await expiredGet.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.expired,
  });

  const swept = await cleanupExpiredCarriedRekeyStagesWorkflow(db, {
    limit: 50,
  });
  expect(swept.deletedStages).toBeGreaterThanOrEqual(1);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, expiredStage.stageId)),
  ).toEqual([]);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, liveStage.stageId)),
  ).toHaveLength(1);

  // DB CHECK constraint parity against MAX_STAGED_CARRIED_REKEYS (1,024).
  const overCapIds = Array.from({ length: MAX_STAGED_CARRIED_REKEYS + 1 }, () =>
    crypto.randomUUID(),
  );
  await expect(
    db.insert(carriedRekeyStages).values({
      expectedContainerIds: overCapIds,
      expiresAt: new Date(Date.now() + 60_000),
      organizationId: tree.organizationId,
      ownerUserId: tree.owner.userId,
      targetContainerId: tree.rootId,
      targetKind: "container_rotation",
      targetPrincipalId: null,
    }),
  ).rejects.toThrow();
  for (const badSeqIndex of [-1, MAX_STAGED_CARRIED_REKEYS]) {
    await expect(
      db.insert(carriedRekeyStageEntries).values({
        containerId: crypto.randomUUID(),
        expectedKeyEpochId: "epoch-1",
        expectedManifestHash: "a".repeat(64),
        expectedParentContainerId: tree.rootId,
        expectedParentKeyEpochId: "epoch-0",
        expectedParentManifestHash: "b".repeat(64),
        expectedPreviousManifestHash: "c".repeat(64),
        mutationRequest: {},
        referencedDeviceHeads: [],
        referencedPolicyRefs: [],
        seqIndex: badSeqIndex,
        stageId: liveStage.stageId,
      }),
    ).rejects.toThrow();
  }

  // Purging organizations return uncoded 409 on create, get, and chunk upload.
  await db
    .update(organizationBilling)
    .set({ status: "deleting" })
    .where(eq(organizationBilling.organizationId, tree.organizationId));
  const purgingResponses = await Promise.all([
    openContainerRotationStage(tree.owner.token, rootStageSpec),
    getCarriedRekeyStageRequest(tree.owner.token, liveStage.stageId),
    uploadCarriedRekeyStageChunkRequest(tree.owner.token, liveStage.stageId, [
      { containerId: child, request: await tree.bareRekeyRequest(child) },
    ]),
  ]);
  for (const response of purgingResponses) {
    expect(response.status).toBe(409);
    const body: unknown = await response.json();
    expect(CarriedRekeyStageFailureResponseSchema.safeParse(body).success).toBe(
      true,
    );
    expect(body).toEqual({ error: "Organization is being purged" });
  }

  // Organization purge deletes stages for the purged org while preserving others.
  const survivorTree = await createOwnedTree(0);
  const survivorChild = await survivorTree.createChild(survivorTree.rootId);
  const survivorStage = await createContainerRotationStage(
    survivorTree.owner.token,
    {
      expectedContainerIds: [survivorChild],
      organizationId: survivorTree.organizationId,
      targetContainerId: survivorTree.rootId,
    },
  );
  const now = new Date();
  await db
    .update(organizationBilling)
    .set({ purgeAfter: new Date(now.getTime() - 1), status: "disabled" })
    .where(eq(organizationBilling.organizationId, tree.organizationId));
  await runOrganizationPurgeMaintenance(createServiceTestRuntime(), {
    now,
    organizationIds: [tree.organizationId],
  });
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.organizationId, tree.organizationId)),
  ).toEqual([]);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, survivorStage.stageId)),
  ).toHaveLength(1);

  // Account deletion deletes stages owned by the deleted user.
  const deletedRes = await submitDeleteAccount(survivorTree.owner.token);
  expect(deletedRes.status).toBe(200);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, survivorStage.stageId)),
  ).toEqual([]);
}, 180_000);
