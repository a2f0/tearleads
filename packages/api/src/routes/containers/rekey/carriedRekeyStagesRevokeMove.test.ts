import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { TestUser } from "@tearleads/test-utils";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  MAX_ROTATION_CONTAINER_REKEYS,
  MAX_STAGED_CARRIED_REKEYS_CHUNK,
} from "@tearleads/validators/util";
import {
  createChildWithState,
  seedGrantedLeavesUnder,
} from "../../../../test/helpers/containers/carriedRekeyCapSeed";
import {
  createContainerRotationStage,
  postContainerAction,
  promoteContainerRotationWithStage,
  signChildRekeyAndDerive,
  signChildRekeyRequest,
  uploadCarriedRekeyStageChunk,
} from "../../../../test/helpers/containers/carriedRekeyStages";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../../test/helpers/containers/containerMutationRotations";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../../test/helpers/containers/ownedContainerTree";
import {
  deriveRotatedContainerState,
  fetchContainerProjection,
} from "../../../../test/helpers/containers/pureApiContainerOps";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../../test/helpers/servedWriterProjection";
import { getCurrentContainerKeyEpoch } from "../../../access/read/containerKekStore";

async function expectProjectionForbidden(
  containerId: string,
  token: string,
): Promise<void> {
  const response = await queryContainerWriterProjectionRequest(
    containerId,
    token,
  );
  const item = decodeServedContainerProjectionItem(await response.json());
  expect("failure" in item ? item.failure.status : 200).toBe(403);
}

async function buildRootRevoke(
  rootProj: Awaited<ReturnType<typeof fetchContainerProjection>>,
  revokedUser: TestUser,
  signer: TestUser,
) {
  return buildRevokeRequest({
    parentKekState: rootProj.parentKekState,
    previous: rootProj.bundle,
    previousContainerPath: rootProj.path,
    previousKekState: rootProj.kekState,
    revokedUser,
    signer,
  });
}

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
  const revokeReq = await buildRootRevoke(rootProj, revokee, tree.owner);
  const rootRevoked = await deriveRotatedContainerState({
    parentBundle: null,
    parentKekState: null,
    paths: [rootProj.path],
    previous: rootProj.bundle,
    request: revokeReq,
  });

  const { request: upperReq, rotated: upperRotated } =
    await signChildRekeyAndDerive({
      childId: upper,
      parentBundle: rootRevoked.bundle,
      parentKekState: rootRevoked.kekState,
      signer: tree.owner,
    });
  const middleReq = await signChildRekeyRequest({
    childId: middle,
    parentBundle: upperRotated.bundle,
    parentKekState: upperRotated.kekState,
    parentPathPrefix: [rootRevoked.bundle],
    signer: tree.owner,
  });

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: [upper, middle],
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  });
  await uploadCarriedRekeyStageChunk(tree.owner.token, stage.stageId, [
    { containerId: upper, request: upperReq },
    { containerId: middle, request: middleReq },
  ]);

  await promoteContainerRotationWithStage({
    action: "revoke",
    containerId: tree.rootId,
    expectedCarriedIds: [upper, middle],
    request: revokeReq,
    stageId: stage.stageId,
    token: tree.owner.token,
  });
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);
  await expectProjectionForbidden(tree.rootId, revokee.token);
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

  const upperReq = await signChildRekeyRequest({
    childId: upper,
    parentBundle: movedRotated.bundle,
    parentKekState: movedRotated.kekState,
    parentPathPrefix: destinationProj.path,
    signer: tree.owner,
  });

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: [upper],
    organizationId: tree.organizationId,
    targetContainerId: moved,
  });
  await uploadCarriedRekeyStageChunk(tree.owner.token, stage.stageId, [
    { containerId: upper, request: upperReq },
  ]);

  await promoteContainerRotationWithStage({
    action: "move",
    containerId: moved,
    expectedCarriedIds: [upper],
    request: moveReq,
    stageId: stage.stageId,
    token: tree.owner.token,
  });
  const keks = await tree.keksOf(lower);
  expect(keks.map((kek) => kek.containerId)).toEqual([
    tree.rootId,
    destination,
    moved,
    upper,
    lower,
  ]);
  expect(isPathCurrent(keks.slice(0, -1))).toBe(true);
}, 180_000);

test("root revoke over 256 owed descendants reports all 257 required ids and promotes via carriedRekeyStageId", async () => {
  const tree = await createOwnedTree(2);
  const [revokee, recipient] = tree.members;
  if (!revokee || !recipient) throw new Error("Expected revokee and recipient");

  await tree.share(tree.rootId, revokee.userId);
  const rootProj = await fetchContainerProjection(tree.owner, tree.rootId);

  const owedCount = MAX_ROTATION_CONTAINER_REKEYS + 1;
  const children: Array<Awaited<ReturnType<typeof createChildWithState>>> = [];
  for (let index = 0; index < owedCount; index += 1) {
    children.push(
      await createChildWithState({
        parent: rootProj.bundle,
        parentKekState: rootProj.kekState,
        signer: tree.owner,
      }),
    );
  }

  // Seed directly granted depth-2 leaves under the first 256 children, then
  // share a real depth-2 leaf under the 257th to exercise the raised 1,024 cap.
  await seedGrantedLeavesUnder(
    tree.organizationId,
    children
      .slice(0, MAX_ROTATION_CONTAINER_REKEYS)
      .map((child) => child.containerId),
  );
  const lastChild = children[owedCount - 1];
  if (!lastChild) throw new Error("Expected 257th child");
  const lastLeaf = await tree.createChild(lastChild.containerId);
  await tree.share(lastLeaf, recipient.userId);

  const revokeReq = await buildRootRevoke(rootProj, revokee, tree.owner);
  const expectedIds = children.map((child) => child.containerId).sort();

  // Without carried rekeys, revoking root reports all 257 owed descendant ids.
  const refused = await postContainerAction(
    tree.owner.token,
    tree.rootId,
    "revoke",
    revokeReq,
  );
  expect(refused.status, (await refused.clone().text()).slice(0, 300)).toBe(
    409,
  );
  expect(await refused.json()).toEqual({
    code: CONTAINER_MUTATION_ERROR_CODES.descendantRekeysRequired,
    error: "Container rotation must carry its descendant rekeys",
    requiredContainerIds: expectedIds,
  });

  // Sign all 257 descendant rekeys against the speculative rotated root, stage
  // them in 64-entry chunks (5 chunks: 64 + 64 + 64 + 64 + 1), and promote.
  const rootRevoked = await deriveRotatedContainerState({
    parentBundle: null,
    parentKekState: null,
    paths: [rootProj.path],
    previous: rootProj.bundle,
    request: revokeReq,
  });
  const childById = new Map(
    children.map((child) => [child.containerId, child]),
  );
  const entries = await Promise.all(
    expectedIds.map(async (containerId) => {
      const child = childById.get(containerId);
      if (!child) throw new Error(`Missing child ${containerId}`);
      const request = await buildRekeyRequest({
        parentKekState: rootRevoked.kekState,
        previous: child.bundle,
        previousContainerPath: [rootRevoked.bundle, child.bundle],
        previousKekState: child.kekState,
        signer: tree.owner,
      });
      return { containerId, request };
    }),
  );

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: expectedIds,
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  });
  for (
    let offset = 0;
    offset < entries.length;
    offset += MAX_STAGED_CARRIED_REKEYS_CHUNK
  ) {
    const chunk = entries.slice(
      offset,
      offset + MAX_STAGED_CARRIED_REKEYS_CHUNK,
    );
    const status = await uploadCarriedRekeyStageChunk(
      tree.owner.token,
      stage.stageId,
      chunk,
    );
    expect(status.stagedContainerIds).toHaveLength(offset + chunk.length);
  }

  await promoteContainerRotationWithStage({
    action: "revoke",
    containerId: tree.rootId,
    expectedCarriedIds: expectedIds,
    request: revokeReq,
    stageId: stage.stageId,
    token: tree.owner.token,
  });
  const sampleIds = [
    expectedIds[0],
    expectedIds[128],
    expectedIds[owedCount - 1],
  ];
  for (const id of sampleIds) {
    if (!id) throw new Error("Expected child id");
    const epoch = await getCurrentContainerKeyEpoch(id, db);
    expect(epoch?.parentContainerKeyEpochId).toBe(
      rootRevoked.kekState.containerKeyEpochId,
    );
  }
  await expectProjectionForbidden(tree.rootId, revokee.token);
}, 180_000);
