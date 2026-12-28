import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStageEntries,
  carriedRekeyStages,
  organizationBilling,
} from "@tearleads/api-shared/schema";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  type CarriedRekeyStageStatusResponse,
  isCarriedRekeyStageStatusResponse,
} from "@tearleads/validators/response";
import {
  MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG,
  MAX_STAGED_CARRIED_REKEYS,
} from "@tearleads/validators/util";
import { eq } from "drizzle-orm";
import { submitDeleteAccount } from "../../../test/helpers/auth/accountDeletionFixtures";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { routeApp } from "../../routeApp";
import { runOrganizationPurgeMaintenance } from "../../services/billing/organizationPurge";
import { cleanupExpiredCarriedRekeyStagesWorkflow } from "../../workflows/containers/carriedRekeyStages";

async function openStage(
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return routeApp.request("/containers/carried-rekey-stages", {
    body: JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
}

async function expectCreatedStage(
  response: Response,
): Promise<CarriedRekeyStageStatusResponse> {
  expect(response.status, (await response.clone().text()).slice(0, 300)).toBe(
    201,
  );
  const body: unknown = await response.json();
  if (!isCarriedRekeyStageStatusResponse(body)) {
    throw new Error("Expected carried-rekey stage status response");
  }
  return body;
}

test("active-stage cap, abandon, expiry sweep, org purge, account deletion, and DB bound parity hold", async () => {
  const tree = await createOwnedTree(0);
  const child = await tree.createChild(tree.rootId);
  const openedIds: string[] = [];

  for (
    let index = 0;
    index < MAX_ACTIVE_CARRIED_REKEY_STAGES_PER_ORG;
    index += 1
  ) {
    const stage = await expectCreatedStage(
      await openStage(tree.owner.token, {
        expectedContainerIds: [child],
        organizationId: tree.organizationId,
        targetContainerId: tree.rootId,
        targetKind: "container_rotation",
      }),
    );
    openedIds.push(stage.stageId);
  }

  // 9th active stage in the same org is refused with 409 limit_reached.
  const atLimit = await openStage(tree.owner.token, {
    expectedContainerIds: [child],
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
    targetKind: "container_rotation",
  });
  expect(atLimit.status).toBe(409);
  expect(await atLimit.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.limitReached,
  });

  // Abandoning one stage frees a slot and returns 204.
  const abandonedId = openedIds[0];
  const expiredId = openedIds[1];
  if (!abandonedId || !expiredId) throw new Error("Expected opened stage ids");

  const abandonRes = await routeApp.request(
    `/containers/carried-rekey-stages/${abandonedId}`,
    {
      headers: { Authorization: `Bearer ${tree.owner.token}` },
      method: "DELETE",
    },
  );
  expect(abandonRes.status).toBe(204);

  const replacement = await expectCreatedStage(
    await openStage(tree.owner.token, {
      expectedContainerIds: [child],
      organizationId: tree.organizationId,
      targetContainerId: tree.rootId,
      targetKind: "container_rotation",
    }),
  );
  const liveId = replacement.stageId;

  // Expired stages fail GET with 409 expired and are removed by the sweep.
  await db
    .update(carriedRekeyStages)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(carriedRekeyStages.id, expiredId));
  const expiredGet = await routeApp.request(
    `/containers/carried-rekey-stages/${expiredId}`,
    {
      headers: { Authorization: `Bearer ${tree.owner.token}` },
      method: "GET",
    },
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
      .where(eq(carriedRekeyStages.id, expiredId)),
  ).toEqual([]);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, liveId)),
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
        stageId: liveId,
      }),
    ).rejects.toThrow();
  }

  // Organization purge deletes stages for the purged org while preserving others.
  const survivorTree = await createOwnedTree(0);
  const survivorChild = await survivorTree.createChild(survivorTree.rootId);
  const survivorStage = await expectCreatedStage(
    await openStage(survivorTree.owner.token, {
      expectedContainerIds: [survivorChild],
      organizationId: survivorTree.organizationId,
      targetContainerId: survivorTree.rootId,
      targetKind: "container_rotation",
    }),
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
