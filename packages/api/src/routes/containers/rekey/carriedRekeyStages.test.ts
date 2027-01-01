import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import type { createTestUser } from "@tearleads/test-utils";
import { CARRIED_REKEY_STAGE_ERROR_CODES } from "@tearleads/validators/response";
import {
  abandonCarriedRekeyStageRequest,
  createContainerRotationStage,
  expectCarriedRekeyStageStatus,
  getCarriedRekeyStageRequest,
  postContainerAction,
  promoteContainerRotationWithStage,
  rekeyContainerWithStage,
  signChildRekeyAndDerive,
  signChildRekeyRequest,
  uploadCarriedRekeyStageChunk,
  uploadCarriedRekeyStageChunkRequest,
} from "../../../../test/helpers/containers/carriedRekeyStages";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../../test/helpers/containers/ownedContainerTree";
import {
  buildBareRekeyMutation,
  fetchContainerProjection,
} from "../../../../test/helpers/containers/pureApiContainerOps";
import { getCurrentContainerKeyEpoch } from "../../../access/read/containerKekStore";

const getStage = getCarriedRekeyStageRequest;
const uploadChunk = uploadCarriedRekeyStageChunkRequest;
const expectStageStatus = expectCarriedRekeyStageStatus;

async function signTwoLevelChain(input: {
  readonly middle: string;
  readonly owner: ReturnType<typeof createTestUser>;
  readonly rootId: string;
  readonly upper: string;
}) {
  const rootRekey = await buildBareRekeyMutation(input.owner, input.rootId);
  const { request: upperReq, rotated: upperRotated } =
    await signChildRekeyAndDerive({
      childId: input.upper,
      parentBundle: rootRekey.bundle,
      parentKekState: rootRekey.kekState,
      signer: input.owner,
    });
  const middleReq = await signChildRekeyRequest({
    childId: input.middle,
    parentBundle: upperRotated.bundle,
    parentKekState: upperRotated.kekState,
    parentPathPrefix: [rootRekey.bundle],
    signer: input.owner,
  });
  return { middleReq, rootRekey, upperReq, upperRotated };
}

async function setupTwoLevelTree() {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");
  const upper = await tree.createChild(tree.rootId);
  const middle = await tree.createChild(upper);
  const leaf = await tree.createChild(middle);
  await tree.share(leaf, writer.userId);
  const openStage = () =>
    createContainerRotationStage(tree.owner.token, {
      expectedContainerIds: [upper, middle],
      organizationId: tree.organizationId,
      targetContainerId: tree.rootId,
    });
  return { leaf, middle, openStage, tree, upper, writer };
}

test("container rotation stages chunks, enforces completeness and mutual exclusion, promotes atomically, and deletes stage", async () => {
  const { leaf, middle, openStage, tree, upper, writer } =
    await setupTwoLevelTree();
  const upperEpochBefore = await getCurrentContainerKeyEpoch(upper, db);

  const { middleReq, rootRekey, upperReq } = await signTwoLevelChain({
    middle,
    owner: tree.owner,
    rootId: tree.rootId,
    upper,
  });

  const stage = await openStage();
  expect(stage.stagedContainerIds).toEqual([]);
  expect(stage.missingContainerIds).toEqual([upper, middle]);
  expect(stage.staleContainerIds).toEqual([]);

  // Chunk 1 uploads `upper`; uncommitted stage stays invisible to committed epochs.
  const afterChunk1 = await uploadCarriedRekeyStageChunk(
    tree.owner.token,
    stage.stageId,
    [{ containerId: upper, request: upperReq }],
  );
  expect(afterChunk1.stagedContainerIds).toEqual([upper]);
  expect(afterChunk1.missingContainerIds).toEqual([middle]);
  expect(await getCurrentContainerKeyEpoch(upper, db)).toEqual(
    upperEpochBefore,
  );

  // Promoting before `middle` is uploaded refuses with 409 incomplete and rolls back.
  const incomplete = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    rootRekey.request,
    stage.stageId,
  );
  expect(incomplete.status).toBe(409);
  expect(await incomplete.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.incomplete,
    missingContainerIds: [middle],
  });

  // Chunk 2 uploads `middle`.
  const afterChunk2 = await uploadCarriedRekeyStageChunk(
    tree.owner.token,
    stage.stageId,
    [{ containerId: middle, request: middleReq }],
  );
  expect(afterChunk2.missingContainerIds).toEqual([]);
  expect(afterChunk2.staleContainerIds).toEqual([]);

  // Combining `carriedRekeyStageId` with inline `containerRekeys` is 400.
  const mixed = await postContainerAction(
    tree.owner.token,
    tree.rootId,
    "rekey",
    {
      ...rootRekey.request,
      carriedRekeyStageId: stage.stageId,
      containerRekeys: [upperReq],
    },
  );
  expect(mixed.status).toBe(400);

  // Non-rotating routes (`/share`) cannot promote a stage.
  const shareWithStage = await postContainerAction(
    tree.owner.token,
    tree.rootId,
    "share",
    { ...rootRekey.request, carriedRekeyStageId: stage.stageId },
  );
  expect(shareWithStage.status).toBe(400);

  // Target mismatch (stage opened for `tree.rootId`, promoted on `upper`) is 409.
  const mismatched = await rekeyContainerWithStage(
    tree.owner.token,
    upper,
    await tree.bareRekeyRequest(upper),
    stage.stageId,
  );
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
    (await abandonCarriedRekeyStageRequest(writer.token, stage.stageId)).status,
  ).toBe(404);

  // Atomic promotion commits root + staged [upper, middle] and deletes stage.
  await promoteContainerRotationWithStage({
    action: "rekey",
    containerId: tree.rootId,
    expectedCarriedIds: [upper, middle],
    request: rootRekey.request,
    stageId: stage.stageId,
    token: tree.owner.token,
  });
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);

  // Replaying promotion with the consumed stage returns 409 stage_not_found (never 404).
  const replayed = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    await tree.bareRootRekeyRequest(),
    stage.stageId,
  );
  expect(replayed.status).toBe(409);
  expect(await replayed.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.notFound,
  });
}, 180_000);

test("concurrent descendant advance triggers direct + cascading parent-chain staleness until re-signed parent-first", async () => {
  const { leaf, middle, openStage, tree, upper } = await setupTwoLevelTree();

  const initial = await signTwoLevelChain({
    middle,
    owner: tree.owner,
    rootId: tree.rootId,
    upper,
  });
  const stage = await openStage();
  await uploadCarriedRekeyStageChunk(tree.owner.token, stage.stageId, [
    { containerId: upper, request: initial.upperReq },
    { containerId: middle, request: initial.middleReq },
  ]);

  // Concurrently advance `upper` (carrying `middle` cleanly on its own).
  const concurrentUpper = await buildBareRekeyMutation(tree.owner, upper);
  const middleProjBefore = await fetchContainerProjection(tree.owner, middle);
  const rootPathEntry = middleProjBefore.path[0];
  if (!rootPathEntry) throw new Error("Expected root path entry");
  const concurrentMiddle = await signChildRekeyRequest({
    childId: middle,
    parentBundle: concurrentUpper.bundle,
    parentKekState: concurrentUpper.kekState,
    parentPathPrefix: [rootPathEntry],
    signer: tree.owner,
  });
  const concurrentCommit = await postContainerAction(
    tree.owner.token,
    upper,
    "rekey",
    { ...concurrentUpper.request, containerRekeys: [concurrentMiddle] },
  );
  expect(concurrentCommit.status).toBe(200);

  // Status inspection reports BOTH `upper` and `middle` stale, parent-first.
  const inspected = await expectStageStatus(
    await getStage(tree.owner.token, stage.stageId),
    200,
  );
  expect(inspected.staleContainerIds).toEqual([upper, middle]);

  // Promotion refuses with 409 stale naming both containers.
  const stalePromote = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    initial.rootRekey.request,
    stage.stageId,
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
  const afterUpperResign = await uploadCarriedRekeyStageChunk(
    tree.owner.token,
    stage.stageId,
    [{ containerId: upper, request: resigned.upperReq }],
  );
  expect(afterUpperResign.staleContainerIds).toEqual([middle]);

  // Re-sign `middle` citing `upper`'s new speculative state -> stage is fresh and promotes.
  const afterMiddleResign = await uploadCarriedRekeyStageChunk(
    tree.owner.token,
    stage.stageId,
    [{ containerId: middle, request: resigned.middleReq }],
  );
  expect(afterMiddleResign.staleContainerIds).toEqual([]);

  const committed = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    resigned.rootRekey.request,
    stage.stageId,
  );
  expect(committed.status, (await committed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);
}, 180_000);
