import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { carriedRekeyStages } from "@tearleads/api-shared/schema";
import type { createTestUser } from "@tearleads/test-utils";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  type CarriedRekeyStageStatusResponse,
  isCarriedRekeyStageStatusResponse,
  isContainerRotationResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../test/helpers/ownedContainerTree";
import {
  buildBareRekeyMutation,
  deriveRotatedContainerState,
  fetchContainerProjection,
} from "../../../test/helpers/pureApiContainerOps";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";
import { routeApp } from "../../routeApp";

function authHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function openStage(
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return routeApp.request("/containers/carried-rekey-stages", {
    body: JSON.stringify(body),
    headers: authHeaders(token),
    method: "POST",
  });
}

async function getStage(token: string, stageId: string): Promise<Response> {
  return routeApp.request(`/containers/carried-rekey-stages/${stageId}`, {
    headers: { Authorization: `Bearer ${token}` },
    method: "GET",
  });
}

async function uploadChunk(
  token: string,
  stageId: string,
  entries: ReadonlyArray<{
    readonly containerId: string;
    readonly request: ContainerMutationRequest;
  }>,
): Promise<Response> {
  return routeApp.request(
    `/containers/carried-rekey-stages/${stageId}/chunks`,
    {
      body: JSON.stringify({ entries }),
      headers: authHeaders(token),
      method: "PUT",
    },
  );
}

async function signTwoLevelChain(input: {
  readonly middle: string;
  readonly owner: ReturnType<typeof createTestUser>;
  readonly rootId: string;
  readonly upper: string;
}) {
  const rootRekey = await buildBareRekeyMutation(input.owner, input.rootId);
  const upperProj = await fetchContainerProjection(input.owner, input.upper);
  const upperReq = await buildRekeyRequest({
    parentKekState: rootRekey.kekState,
    previous: upperProj.bundle,
    previousContainerPath: [rootRekey.bundle, upperProj.bundle],
    previousKekState: upperProj.kekState,
    signer: input.owner,
  });
  const upperRotated = await deriveRotatedContainerState({
    parentBundle: rootRekey.bundle,
    parentKekState: rootRekey.kekState,
    paths: [[rootRekey.bundle, upperProj.bundle]],
    previous: upperProj.bundle,
    request: upperReq,
  });
  const middleProj = await fetchContainerProjection(input.owner, input.middle);
  const middlePath = [rootRekey.bundle, upperRotated.bundle, middleProj.bundle];
  const middleReq = await buildRekeyRequest({
    parentKekState: upperRotated.kekState,
    previous: middleProj.bundle,
    previousContainerPath: middlePath,
    previousKekState: middleProj.kekState,
    signer: input.owner,
  });
  return { middleReq, rootRekey, upperReq, upperRotated };
}

async function expectStageStatus(
  response: Response,
  expectedStatus: 200 | 201,
): Promise<CarriedRekeyStageStatusResponse> {
  expect(response.status, (await response.clone().text()).slice(0, 300)).toBe(
    expectedStatus,
  );
  const body: unknown = await response.json();
  if (!isCarriedRekeyStageStatusResponse(body)) {
    throw new Error("Expected carried-rekey stage status response");
  }
  return body;
}

test("container rotation stages chunks, enforces completeness and mutual exclusion, promotes atomically, and deletes stage", async () => {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");

  const upper = await tree.createChild(tree.rootId);
  const middle = await tree.createChild(upper);
  const leaf = await tree.createChild(middle);
  await tree.share(leaf, writer.userId);
  const upperEpochBefore = await getCurrentContainerKeyEpoch(upper, db);

  const { middleReq, rootRekey, upperReq } = await signTwoLevelChain({
    middle,
    owner: tree.owner,
    rootId: tree.rootId,
    upper,
  });

  const stage = await expectStageStatus(
    await openStage(tree.owner.token, {
      expectedContainerIds: [upper, middle],
      organizationId: tree.organizationId,
      targetContainerId: tree.rootId,
      targetKind: "container_rotation",
    }),
    201,
  );
  expect(stage.stagedContainerIds).toEqual([]);
  expect(stage.missingContainerIds).toEqual([upper, middle]);
  expect(stage.staleContainerIds).toEqual([]);

  // Chunk 1 uploads `upper`; uncommitted stage stays invisible to committed epochs.
  const afterChunk1 = await expectStageStatus(
    await uploadChunk(tree.owner.token, stage.stageId, [
      { containerId: upper, request: upperReq },
    ]),
    200,
  );
  expect(afterChunk1.stagedContainerIds).toEqual([upper]);
  expect(afterChunk1.missingContainerIds).toEqual([middle]);
  expect(await getCurrentContainerKeyEpoch(upper, db)).toEqual(
    upperEpochBefore,
  );

  // Promoting before `middle` is uploaded refuses with 409 incomplete and rolls back.
  const incomplete = await routeApp.request(
    `/containers/${tree.rootId}/rekey`,
    {
      body: JSON.stringify({
        ...rootRekey.request,
        carriedRekeyStageId: stage.stageId,
      }),
      headers: authHeaders(tree.owner.token),
      method: "POST",
    },
  );
  expect(incomplete.status).toBe(409);
  expect(await incomplete.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.incomplete,
    missingContainerIds: [middle],
  });

  // Chunk 2 uploads `middle`.
  const afterChunk2 = await expectStageStatus(
    await uploadChunk(tree.owner.token, stage.stageId, [
      { containerId: middle, request: middleReq },
    ]),
    200,
  );
  expect(afterChunk2.missingContainerIds).toEqual([]);
  expect(afterChunk2.staleContainerIds).toEqual([]);

  // Combining `carriedRekeyStageId` with inline `containerRekeys` is 400.
  const mixed = await routeApp.request(`/containers/${tree.rootId}/rekey`, {
    body: JSON.stringify({
      ...rootRekey.request,
      carriedRekeyStageId: stage.stageId,
      containerRekeys: [upperReq],
    }),
    headers: authHeaders(tree.owner.token),
    method: "POST",
  });
  expect(mixed.status).toBe(400);

  // Non-rotating routes (`/share`) cannot promote a stage.
  const shareWithStage = await routeApp.request(
    `/containers/${tree.rootId}/share`,
    {
      body: JSON.stringify({
        ...rootRekey.request,
        carriedRekeyStageId: stage.stageId,
      }),
      headers: authHeaders(tree.owner.token),
      method: "POST",
    },
  );
  expect(shareWithStage.status).toBe(400);

  // Target mismatch (stage opened for `tree.rootId`, promoted on `upper`) is 409.
  const mismatched = await routeApp.request(`/containers/${upper}/rekey`, {
    body: JSON.stringify({
      ...(await tree.bareRekeyRequest(upper)),
      carriedRekeyStageId: stage.stageId,
    }),
    headers: authHeaders(tree.owner.token),
    method: "POST",
  });
  expect(mismatched.status).toBe(409);
  expect(await mismatched.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.targetMismatch,
  });

  // Other org members cannot read, upload to, delete, or promote the owner's stage.
  expect((await getStage(writer.token, stage.stageId)).status).toBe(404);
  expect(
    (
      await uploadChunk(writer.token, stage.stageId, [
        { containerId: upper, request: upperReq },
      ])
    ).status,
  ).toBe(404);
  expect(
    (
      await routeApp.request(
        `/containers/carried-rekey-stages/${stage.stageId}`,
        {
          headers: { Authorization: `Bearer ${writer.token}` },
          method: "DELETE",
        },
      )
    ).status,
  ).toBe(404);

  // Atomic promotion commits root + staged [upper, middle] and deletes stage.
  const promoted = await routeApp.request(`/containers/${tree.rootId}/rekey`, {
    body: JSON.stringify({
      ...rootRekey.request,
      carriedRekeyStageId: stage.stageId,
    }),
    headers: authHeaders(tree.owner.token),
    method: "POST",
  });
  expect(promoted.status, (await promoted.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const promotedBody: unknown = await promoted.json();
  expect(isContainerRotationResponse(promotedBody)).toBe(true);
  if (isContainerRotationResponse(promotedBody)) {
    expect(promotedBody.containerRekeys?.map((r) => r.containerId)).toEqual([
      upper,
      middle,
    ]);
  }
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, stage.stageId)),
  ).toEqual([]);

  // Replaying promotion with the consumed stage returns 409 stage_not_found (never 404).
  const replayed = await routeApp.request(`/containers/${tree.rootId}/rekey`, {
    body: JSON.stringify({
      ...(await tree.bareRootRekeyRequest()),
      carriedRekeyStageId: stage.stageId,
    }),
    headers: authHeaders(tree.owner.token),
    method: "POST",
  });
  expect(replayed.status).toBe(409);
  expect(await replayed.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.notFound,
  });
}, 180_000);

test("concurrent descendant advance triggers direct + cascading parent-chain staleness until re-signed parent-first", async () => {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");

  const upper = await tree.createChild(tree.rootId);
  const middle = await tree.createChild(upper);
  const leaf = await tree.createChild(middle);
  await tree.share(leaf, writer.userId);

  const initial = await signTwoLevelChain({
    middle,
    owner: tree.owner,
    rootId: tree.rootId,
    upper,
  });
  const stage = await expectStageStatus(
    await openStage(tree.owner.token, {
      expectedContainerIds: [upper, middle],
      organizationId: tree.organizationId,
      targetContainerId: tree.rootId,
      targetKind: "container_rotation",
    }),
    201,
  );
  await expectStageStatus(
    await uploadChunk(tree.owner.token, stage.stageId, [
      { containerId: upper, request: initial.upperReq },
      { containerId: middle, request: initial.middleReq },
    ]),
    200,
  );

  // Concurrently advance `upper` (carrying `middle` cleanly on its own).
  const concurrentUpper = await buildBareRekeyMutation(tree.owner, upper);
  const middleProjBefore = await fetchContainerProjection(tree.owner, middle);
  const rootPathEntry = middleProjBefore.path[0];
  if (!rootPathEntry) throw new Error("Expected root path entry");
  const concurrentMiddle = await buildRekeyRequest({
    parentKekState: concurrentUpper.kekState,
    previous: middleProjBefore.bundle,
    previousContainerPath: [
      rootPathEntry,
      concurrentUpper.bundle,
      middleProjBefore.bundle,
    ],
    previousKekState: middleProjBefore.kekState,
    signer: tree.owner,
  });
  const concurrentCommit = await routeApp.request(
    `/containers/${upper}/rekey`,
    {
      body: JSON.stringify({
        ...concurrentUpper.request,
        containerRekeys: [concurrentMiddle],
      }),
      headers: authHeaders(tree.owner.token),
      method: "POST",
    },
  );
  expect(concurrentCommit.status).toBe(200);

  // Status inspection reports BOTH `upper` and `middle` stale, parent-first.
  const inspected = await expectStageStatus(
    await getStage(tree.owner.token, stage.stageId),
    200,
  );
  expect(inspected.staleContainerIds).toEqual([upper, middle]);

  // Promotion refuses with 409 stale naming both containers.
  const stalePromote = await routeApp.request(
    `/containers/${tree.rootId}/rekey`,
    {
      body: JSON.stringify({
        ...initial.rootRekey.request,
        carriedRekeyStageId: stage.stageId,
      }),
      headers: authHeaders(tree.owner.token),
      method: "POST",
    },
  );
  expect(stalePromote.status).toBe(409);
  expect(await stalePromote.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.stale,
    staleContainerIds: [upper, middle],
  });

  // Re-sign ONLY `upper` against the new heads; `middle` stays stale because
  // it still cites `upper`'s superseded speculative manifest hash & epoch.
  const resigned = await signTwoLevelChain({
    middle,
    owner: tree.owner,
    rootId: tree.rootId,
    upper,
  });
  const afterUpperResign = await expectStageStatus(
    await uploadChunk(tree.owner.token, stage.stageId, [
      { containerId: upper, request: resigned.upperReq },
    ]),
    200,
  );
  expect(afterUpperResign.staleContainerIds).toEqual([middle]);

  // Re-sign `middle` citing `upper`'s new speculative state -> stage is fresh and promotes.
  const afterMiddleResign = await expectStageStatus(
    await uploadChunk(tree.owner.token, stage.stageId, [
      { containerId: middle, request: resigned.middleReq },
    ]),
    200,
  );
  expect(afterMiddleResign.staleContainerIds).toEqual([]);

  const committed = await routeApp.request(`/containers/${tree.rootId}/rekey`, {
    body: JSON.stringify({
      ...resigned.rootRekey.request,
      carriedRekeyStageId: stage.stageId,
    }),
    headers: authHeaders(tree.owner.token),
    method: "POST",
  });
  expect(committed.status, (await committed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);
}, 180_000);
