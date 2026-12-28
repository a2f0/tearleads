import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import { carriedRekeyStages } from "@tearleads/api-shared/schema";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  type CarriedRekeyStageStatusResponse,
  CONTAINER_MUTATION_ERROR_CODES,
  isCarriedRekeyStageStatusResponse,
  isContainerRotationResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import { createOwnedTree } from "../../../test/helpers/ownedContainerTree";
import {
  holdAccessManifestHeadForUpdate,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import {
  buildBareRekeyMutation,
  fetchContainerProjection,
} from "../../../test/helpers/pureApiContainerOps";
import { routeApp } from "../../routeApp";
import { cleanupExpiredCarriedRekeyStagesWorkflow } from "../../workflows/containers/carriedRekeyStages";

const concurrencyTimeoutMs = 60_000;

async function prepareStagedRootRotation() {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");
  const upper = await tree.createChild(tree.rootId);
  const leaf = await tree.createChild(upper);
  await tree.share(leaf, writer.userId);

  const rootRekey = await buildBareRekeyMutation(tree.owner, tree.rootId);
  const upperProjection = await fetchContainerProjection(tree.owner, upper);
  const carriedUpper = await buildRekeyRequest({
    parentKekState: rootRekey.kekState,
    previous: upperProjection.bundle,
    previousContainerPath: [rootRekey.bundle, upperProjection.bundle],
    previousKekState: upperProjection.kekState,
    signer: tree.owner,
  });

  const created = await routeApp.request("/containers/carried-rekey-stages", {
    body: JSON.stringify({
      expectedContainerIds: [upper],
      organizationId: tree.organizationId,
      targetContainerId: tree.rootId,
      targetKind: "container_rotation",
    }),
    headers: {
      Authorization: `Bearer ${tree.owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(created.status).toBe(201);
  const stage: unknown = await created.json();
  if (!isCarriedRekeyStageStatusResponse(stage)) {
    throw new Error("Expected carried-rekey stage status");
  }
  const uploaded = await routeApp.request(
    `/containers/carried-rekey-stages/${stage.stageId}/chunks`,
    {
      body: JSON.stringify({
        entries: [{ containerId: upper, request: carriedUpper }],
      }),
      headers: {
        Authorization: `Bearer ${tree.owner.token}`,
        "Content-Type": "application/json",
      },
      method: "PUT",
    },
  );
  expect(uploaded.status).toBe(200);
  return { rootRekey, stage, tree, upper };
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "concurrent promotions of the same carried-rekey stage commit exactly once",
  async () => {
    const { rootRekey, stage, tree, upper } = await prepareStagedRootRotation();
    const promote = () =>
      Promise.resolve(
        routeApp.request(`/containers/${tree.rootId}/rekey`, {
          body: JSON.stringify({
            ...rootRekey.request,
            carriedRekeyStageId: stage.stageId,
          }),
          headers: {
            Authorization: `Bearer ${tree.owner.token}`,
            "Content-Type": "application/json",
          },
          method: "POST",
        }),
      );

    const headLock = await holdAccessManifestHeadForUpdate({
      objectId: tree.rootId,
      objectKind: "container",
    });
    const contenders: Promise<Response>[] = [];
    let syncError: unknown;
    try {
      contenders.push(promote());
      await waitForPostgresLockWait({
        blockerPid: headLock.backendPid,
        queryFragment: "access_manifest_heads",
      });
      contenders.push(promote());
      await waitForPostgresLockWait({
        blockerPid: headLock.backendPid,
        queryFragment: "organization_read_model_heads",
      });
    } catch (error) {
      syncError = error;
    } finally {
      await headLock.release();
    }
    const responses = await Promise.all(contenders);
    if (syncError) throw syncError;

    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const winner = responses.find((response) => response.status === 200);
    const loser = responses.find((response) => response.status === 409);
    if (!winner || !loser) throw new Error("Expected one winner and one loser");

    const winnerBody: unknown = await winner.json();
    expect(isContainerRotationResponse(winnerBody)).toBe(true);
    if (isContainerRotationResponse(winnerBody)) {
      expect(winnerBody.containerRekeys?.map((r) => r.containerId)).toEqual([
        upper,
      ]);
    }

    const loserBody: unknown = await loser.json();
    expect([
      CARRIED_REKEY_STAGE_ERROR_CODES.notFound,
      CONTAINER_MUTATION_ERROR_CODES.stateStale,
    ]).toContain(Reflect.get(Object(loserBody), "code"));

    expect(
      await db
        .select({ id: carriedRekeyStages.id })
        .from(carriedRekeyStages)
        .where(eq(carriedRekeyStages.id, stage.stageId)),
    ).toEqual([]);
  },
  concurrencyTimeoutMs,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "expiry sweep uses SKIP LOCKED and does not block behind a locked stage row",
  async () => {
    const { stage: lockedStage } = await prepareStagedRootRotation();
    const { stage: unlockedStage } = await prepareStagedRootRotation();
    const expiredAt = new Date(Date.now() - 60_000);
    for (const candidate of [
      lockedStage,
      unlockedStage,
    ] satisfies CarriedRekeyStageStatusResponse[]) {
      await db
        .update(carriedRekeyStages)
        .set({ expiresAt: expiredAt })
        .where(eq(carriedRekeyStages.id, candidate.stageId));
    }

    let sweepResult: { readonly deletedStages: number } | undefined;
    await db.transaction(async (tx) => {
      await tx
        .select({ id: carriedRekeyStages.id })
        .from(carriedRekeyStages)
        .where(eq(carriedRekeyStages.id, lockedStage.stageId))
        .for("update");

      // Runs on an independent connection/transaction: SKIP LOCKED must sweep
      // the unlocked expired stage immediately without blocking on lockedStage.
      sweepResult = await cleanupExpiredCarriedRekeyStagesWorkflow(db, {
        limit: 100,
      });
    });

    expect(sweepResult?.deletedStages).toBeGreaterThanOrEqual(1);
    expect(
      await db
        .select({ id: carriedRekeyStages.id })
        .from(carriedRekeyStages)
        .where(eq(carriedRekeyStages.id, unlockedStage.stageId)),
    ).toEqual([]);
    expect(
      await db
        .select({ id: carriedRekeyStages.id })
        .from(carriedRekeyStages)
        .where(eq(carriedRekeyStages.id, lockedStage.stageId)),
    ).toHaveLength(1);

    // Once released, the next sweep deletes the previously locked stage too.
    const secondSweep = await cleanupExpiredCarriedRekeyStagesWorkflow(db, {
      limit: 100,
    });
    expect(secondSweep.deletedStages).toBeGreaterThanOrEqual(1);
    expect(
      await db
        .select({ id: carriedRekeyStages.id })
        .from(carriedRekeyStages)
        .where(eq(carriedRekeyStages.id, lockedStage.stageId)),
    ).toEqual([]);
  },
  concurrencyTimeoutMs,
);
