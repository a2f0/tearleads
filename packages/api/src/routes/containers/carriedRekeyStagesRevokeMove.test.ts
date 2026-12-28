import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { carriedRekeyStages } from "@tearleads/api-shared/schema";
import { isContainerRotationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  carriedRekeyStageHeaders,
  createContainerRotationStage,
  expectCarriedRekeyStageStatus,
  uploadCarriedRekeyStageChunkRequest,
} from "../../../test/helpers/carriedRekeyStages";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containerMutationRotations";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../test/helpers/ownedContainerTree";
import {
  deriveRotatedContainerState,
  fetchContainerProjection,
} from "../../../test/helpers/pureApiContainerOps";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

test("staged revoke promotes carried descendants and strips the revoked recipient", async () => {
  const tree = await createOwnedTree(2);
  const [revokee, writer] = tree.members;
  if (!revokee || !writer) {
    throw new Error("Expected revokee and writer");
  }

  await tree.share(tree.rootId, revokee.userId);
  const upper = await tree.createChild(tree.rootId);
  const middle = await tree.createChild(upper);
  const leaf = await tree.createChild(middle);
  await tree.share(leaf, writer.userId);

  const rootProj = await fetchContainerProjection(tree.owner, tree.rootId);
  const revokeReq = await buildRevokeRequest({
    parentKekState: rootProj.parentKekState,
    previous: rootProj.bundle,
    previousContainerPath: rootProj.path,
    previousKekState: rootProj.kekState,
    revokedUser: revokee,
    signer: tree.owner,
  });
  const rootRevoked = await deriveRotatedContainerState({
    parentBundle: null,
    parentKekState: null,
    paths: [rootProj.path],
    previous: rootProj.bundle,
    request: revokeReq,
  });

  const upperProj = await fetchContainerProjection(tree.owner, upper);
  const upperReq = await buildRekeyRequest({
    parentKekState: rootRevoked.kekState,
    previous: upperProj.bundle,
    previousContainerPath: [rootRevoked.bundle, upperProj.bundle],
    previousKekState: upperProj.kekState,
    signer: tree.owner,
  });
  const upperRotated = await deriveRotatedContainerState({
    parentBundle: rootRevoked.bundle,
    parentKekState: rootRevoked.kekState,
    paths: [[rootRevoked.bundle, upperProj.bundle]],
    previous: upperProj.bundle,
    request: upperReq,
  });

  const middleProj = await fetchContainerProjection(tree.owner, middle);
  const middleReq = await buildRekeyRequest({
    parentKekState: upperRotated.kekState,
    previous: middleProj.bundle,
    previousContainerPath: [
      rootRevoked.bundle,
      upperRotated.bundle,
      middleProj.bundle,
    ],
    previousKekState: middleProj.kekState,
    signer: tree.owner,
  });

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: [upper, middle],
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  });
  await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(tree.owner.token, stage.stageId, [
      { containerId: upper, request: upperReq },
      { containerId: middle, request: middleReq },
    ]),
    200,
  );

  const promoted = await routeApp.request(`/containers/${tree.rootId}/revoke`, {
    body: JSON.stringify({
      ...revokeReq,
      carriedRekeyStageId: stage.stageId,
    }),
    headers: carriedRekeyStageHeaders(tree.owner.token),
    method: "POST",
  });
  expect(promoted.status, (await promoted.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const body: unknown = await promoted.json();
  expect(isContainerRotationResponse(body)).toBe(true);
  if (isContainerRotationResponse(body)) {
    expect(body.containerRekeys?.map((item) => item.containerId)).toEqual([
      upper,
      middle,
    ]);
  }
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);
  const revokeeProjectionRes = await queryContainerWriterProjectionRequest(
    tree.rootId,
    revokee.token,
  );
  const revokeeItem = decodeServedContainerProjectionItem(
    await revokeeProjectionRes.json(),
  );
  expect("failure" in revokeeItem ? revokeeItem.failure.status : 200).toBe(403);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, stage.stageId)),
  ).toEqual([]);
}, 180_000);

test("staged move promotes carried descendants onto the destination path", async () => {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");

  const source = await tree.createChild(tree.rootId);
  const destination = await tree.createChild(tree.rootId);
  const moved = await tree.createChild(source);
  const upper = await tree.createChild(moved);
  const lower = await tree.createChild(upper);
  await tree.share(lower, writer.userId);

  const [movedProj, destinationProj] = await Promise.all([
    fetchContainerProjection(tree.owner, moved),
    fetchContainerProjection(tree.owner, destination),
  ]);
  const moveReq = await buildMoveRequest({
    destinationParent: destinationProj.bundle,
    destinationParentKekState: destinationProj.kekState,
    destinationParentPath: destinationProj.path,
    previous: movedProj.bundle,
    previousContainerPath: movedProj.path,
    previousKekState: movedProj.kekState,
    signer: tree.owner,
  });
  const movedRotated = await deriveRotatedContainerState({
    parentBundle: destinationProj.bundle,
    parentKekState: destinationProj.kekState,
    paths: [movedProj.path, destinationProj.path],
    previous: movedProj.bundle,
    request: moveReq,
  });

  const upperProj = await fetchContainerProjection(tree.owner, upper);
  const upperReq = await buildRekeyRequest({
    parentKekState: movedRotated.kekState,
    previous: upperProj.bundle,
    previousContainerPath: [
      ...destinationProj.path,
      movedRotated.bundle,
      upperProj.bundle,
    ],
    previousKekState: upperProj.kekState,
    signer: tree.owner,
  });

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: [upper],
    organizationId: tree.organizationId,
    targetContainerId: moved,
  });
  await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(tree.owner.token, stage.stageId, [
      { containerId: upper, request: upperReq },
    ]),
    200,
  );

  const promoted = await routeApp.request(`/containers/${moved}/move`, {
    body: JSON.stringify({
      ...moveReq,
      carriedRekeyStageId: stage.stageId,
    }),
    headers: carriedRekeyStageHeaders(tree.owner.token),
    method: "POST",
  });
  expect(promoted.status, (await promoted.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const body: unknown = await promoted.json();
  expect(isContainerRotationResponse(body)).toBe(true);
  if (isContainerRotationResponse(body)) {
    expect(body.containerRekeys?.map((item) => item.containerId)).toEqual([
      upper,
    ]);
  }
  const keks = await tree.keksOf(lower);
  expect(keks.map((kek) => kek.containerId)).toEqual([
    tree.rootId,
    destination,
    moved,
    upper,
    lower,
  ]);
  expect(isPathCurrent(keks.slice(0, -1))).toBe(true);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, stage.stageId)),
  ).toEqual([]);
}, 180_000);
