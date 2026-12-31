import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { carriedRekeyStages } from "@tearleads/api-shared/schema";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  isContainerRotationResponse,
} from "@tearleads/validators/response";
import { MAX_STAGED_CARRIED_REKEYS_CHUNK } from "@tearleads/validators/util";
import { eq, inArray } from "drizzle-orm";
import {
  createContainerRotationStage,
  expectCarriedRekeyStageStatus,
  getCarriedRekeyStageRequest,
  rekeyContainerWithStage,
  uploadCarriedRekeyStageChunkRequest,
} from "../../../../test/helpers/containers/carriedRekeyStages";
import { buildRekeyRequest } from "../../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromResponse,
  createChild,
  kekStateFromResponse,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import { buildRootContainerRekeyMutation } from "../../../../test/helpers/containers/containerRekey";
import { buildGroupGrantRequest } from "../../../../test/helpers/containers/containerShareRequests";
import { rotateUserKeyEpoch } from "../../../../test/helpers/containers/mutationFixtures";
import {
  createOwnedTree,
  isPathCurrent,
} from "../../../../test/helpers/containers/ownedContainerTree";
import {
  buildBareRekeyMutation,
  fetchContainerProjection,
} from "../../../../test/helpers/containers/pureApiContainerOps";
import { withStoredContainerMutation } from "../../../../test/helpers/containers/storedContainerMutation";
import { bootstrapRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import { putGroupPrincipalPolicy } from "../../../../test/helpers/principals/groupPolicyContainerCommits";
import { registeredUser } from "../../../../test/helpers/registerUser";
import { getCurrentContainerKeyEpoch } from "../../../access/read/containerKekStore";
import { cleanupExpiredCarriedRekeyStagesWorkflow } from "../../../workflows/containers/carriedRekeyStages";

test("container rotation streams 65 staged entries across two 64-row pages in exact seqIndex order", async () => {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");

  const childCount = MAX_STAGED_CARRIED_REKEYS_CHUNK + 1;
  const children: string[] = [];
  for (let index = 0; index < childCount; index += 1) {
    children.push(await tree.createChild(tree.rootId));
  }
  const lastChild = children[childCount - 1];
  const firstChild = children[0];
  if (!firstChild || !lastChild) throw new Error("Expected staged children");
  const leaf = await tree.createChild(lastChild);
  await tree.share(leaf, writer.userId);

  const rootRekey = await buildBareRekeyMutation(tree.owner, tree.rootId);
  const entries = await Promise.all(
    children.map(async (containerId) => {
      const projection = await fetchContainerProjection(
        tree.owner,
        containerId,
      );
      const request = await buildRekeyRequest({
        parentKekState: rootRekey.kekState,
        previous: projection.bundle,
        previousContainerPath: [rootRekey.bundle, projection.bundle],
        previousKekState: projection.kekState,
        signer: tree.owner,
      });
      return { containerId, request };
    }),
  );

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: children,
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  });
  // Upload in two chunks: 64 entries + 1 entry.
  const afterChunk1 = await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(
      tree.owner.token,
      stage.stageId,
      entries.slice(0, MAX_STAGED_CARRIED_REKEYS_CHUNK),
    ),
    200,
  );
  expect(afterChunk1.stagedContainerIds).toHaveLength(
    MAX_STAGED_CARRIED_REKEYS_CHUNK,
  );
  expect(afterChunk1.missingContainerIds).toEqual([lastChild]);

  const afterChunk2 = await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(
      tree.owner.token,
      stage.stageId,
      entries.slice(MAX_STAGED_CARRIED_REKEYS_CHUNK),
    ),
    200,
  );
  expect(afterChunk2.missingContainerIds).toEqual([]);
  expect(afterChunk2.staleContainerIds).toEqual([]);

  const promoted = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    rootRekey.request,
    stage.stageId,
  );
  expect(promoted.status, (await promoted.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const body: unknown = await promoted.json();
  expect(isContainerRotationResponse(body)).toBe(true);
  if (isContainerRotationResponse(body)) {
    expect(body.containerRekeys?.map((item) => item.containerId)).toEqual(
      children,
    );
  }
  const [firstEpoch, lastEpoch] = await Promise.all([
    getCurrentContainerKeyEpoch(firstChild, db),
    getCurrentContainerKeyEpoch(lastChild, db),
  ]);
  expect(firstEpoch?.parentContainerKeyEpochId).toBe(
    rootRekey.kekState.containerKeyEpochId,
  );
  expect(lastEpoch?.parentContainerKeyEpochId).toBe(
    rootRekey.kekState.containerKeyEpochId,
  );
  expect(isPathCurrent((await tree.keksOf(leaf)).slice(0, -1))).toBe(true);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, stage.stageId)),
  ).toEqual([]);
}, 180_000);

test("expired stages refuse chunk upload and promotion, and sweep drains multiple batches", async () => {
  const tree = await createOwnedTree(1);
  const [writer] = tree.members;
  if (!writer) throw new Error("Expected writer");
  const child = await tree.createChild(tree.rootId);
  await tree.share(tree.rootId, writer.userId);
  const rootEpochBefore = await getCurrentContainerKeyEpoch(tree.rootId, db);

  const rootRekey = await buildBareRekeyMutation(tree.owner, tree.rootId);
  const childProj = await fetchContainerProjection(tree.owner, child);
  const childReq = await buildRekeyRequest({
    parentKekState: rootRekey.kekState,
    previous: childProj.bundle,
    previousContainerPath: [rootRekey.bundle, childProj.bundle],
    previousKekState: childProj.kekState,
    signer: tree.owner,
  });

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: [child],
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  });
  await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(tree.owner.token, stage.stageId, [
      { containerId: child, request: childReq },
    ]),
    200,
  );

  await db
    .update(carriedRekeyStages)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(carriedRekeyStages.id, stage.stageId));

  const expiredUpload = await uploadCarriedRekeyStageChunkRequest(
    tree.owner.token,
    stage.stageId,
    [{ containerId: child, request: childReq }],
  );
  expect(expiredUpload.status).toBe(409);
  expect(await expiredUpload.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.expired,
  });

  const expiredPromote = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    rootRekey.request,
    stage.stageId,
  );
  expect(expiredPromote.status).toBe(409);
  expect(await expiredPromote.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.expired,
  });
  expect(await getCurrentContainerKeyEpoch(tree.rootId, db)).toEqual(
    rootEpochBefore,
  );

  // Open 5 expired stages across 2 writers and drain them in 2-row batches.
  const batchStageIds: string[] = [stage.stageId];
  for (const actor of [tree.owner, tree.owner, writer, writer]) {
    const opened = await createContainerRotationStage(actor.token, {
      expectedContainerIds: [child],
      organizationId: tree.organizationId,
      targetContainerId: tree.rootId,
    });
    batchStageIds.push(opened.stageId);
  }
  await db
    .update(carriedRekeyStages)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(inArray(carriedRekeyStages.id, batchStageIds));

  const drained = await cleanupExpiredCarriedRekeyStagesWorkflow(db, {
    limit: 2,
    maxBatches: 10,
  });
  expect(drained.deletedStages).toBeGreaterThanOrEqual(batchStageIds.length);
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(inArray(carriedRekeyStages.id, batchStageIds)),
  ).toEqual([]);
}, 120_000);

test("user key-epoch staleness, group policy staleness, and malformed citation UUIDs are enforced", async () => {
  const tree = await createOwnedTree(1);
  const [recipient] = tree.members;
  if (!recipient) throw new Error("Expected recipient");
  const upper = await tree.createChild(tree.rootId);
  await tree.share(upper, recipient.userId);

  const rootRekey = await buildBareRekeyMutation(tree.owner, tree.rootId);
  const upperProj = await fetchContainerProjection(tree.owner, upper);
  const upperReq = await buildRekeyRequest({
    parentKekState: rootRekey.kekState,
    previous: upperProj.bundle,
    previousContainerPath: [rootRekey.bundle, upperProj.bundle],
    previousKekState: upperProj.kekState,
    signer: tree.owner,
  });

  const stage = await createContainerRotationStage(tree.owner.token, {
    expectedContainerIds: [upper],
    organizationId: tree.organizationId,
    targetContainerId: tree.rootId,
  });

  // Malformed UUIDs in parentKekRef.containerId and userRecipientKeys[].userId return 400.
  const upperParentKekRef = upperReq.parentKekRef;
  if (!upperParentKekRef) throw new Error("Expected parentKekRef");
  const badParentUuid = await uploadCarriedRekeyStageChunkRequest(
    tree.owner.token,
    stage.stageId,
    [
      {
        containerId: upper,
        request: {
          ...upperReq,
          parentKekRef: {
            ...upperParentKekRef,
            containerId: "not-a-uuid",
          },
        },
      },
    ],
  );
  expect(badParentUuid.status).toBe(400);

  const firstRecipientKey = upperReq.userRecipientKeys?.[0];
  if (!firstRecipientKey) throw new Error("Expected direct user recipient key");
  const badRecipientUuid = await uploadCarriedRekeyStageChunkRequest(
    tree.owner.token,
    stage.stageId,
    [
      {
        containerId: upper,
        request: {
          ...upperReq,
          userRecipientKeys: [
            { ...firstRecipientKey, userId: "not-a-uuid" },
            ...(upperReq.userRecipientKeys?.slice(1) ?? []),
          ],
        },
      },
    ],
  );
  expect(badRecipientUuid.status).toBe(400);

  // Valid upload is fresh until the cited user rotates their device key epoch.
  const uploaded = await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(tree.owner.token, stage.stageId, [
      { containerId: upper, request: upperReq },
    ]),
    200,
  );
  expect(uploaded.staleContainerIds).toEqual([]);

  await rotateUserKeyEpoch(recipient);
  const afterKeyRotate = await expectCarriedRekeyStageStatus(
    await getCarriedRekeyStageRequest(tree.owner.token, stage.stageId),
    200,
  );
  expect(afterKeyRotate.staleContainerIds).toEqual([upper]);

  const staleByUserKey = await rekeyContainerWithStage(
    tree.owner.token,
    tree.rootId,
    rootRekey.request,
    stage.stageId,
  );
  expect(staleByUserKey.status).toBe(409);
  expect(await staleByUserKey.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.stale,
    staleContainerIds: [upper],
  });

  // Group policy staleness: a staged child citing a group granted on root
  // becomes stale when that group advances while the child's head is unchanged.
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const rootOrgId = Reflect.get(root.bundle.state, "organizationId");
  if (typeof rootOrgId !== "string") throw new Error("Expected org id");
  const groupId = crypto.randomUUID();
  const groupKem = generateKemSeedAndKeyPair();
  const initialGroup = await putGroupPrincipalPolicy({
    actor: owner,
    principalId: groupId,
    principalKem: groupKem,
  });
  const grantedGroup = await putGroupPrincipalPolicy({
    actor: owner,
    grants: [{ accessLevel: "read", containerId: root.kekState.containerId }],
    keyEpoch: initialGroup.policy.keyEpoch,
    members: initialGroup.policy.projection.map((member) => ({
      userId: member.userId,
    })),
    prepareContainerMutations: async ({ policy, reference }) => [
      await buildGroupGrantRequest({
        accessLevel: "read",
        parentKekState: null,
        previous: root.bundle,
        previousContainerPath: [root.bundle],
        previousKekState: root.kekState,
        principalPolicy: policy,
        principalReference: reference,
        signer: owner,
      }),
    ],
    prevStateHash: initialGroup.stateHash,
    principalId: groupId,
    principalKem: groupKem,
    projection: [...initialGroup.policy.projection],
    version: initialGroup.policy.version + 1,
  });
  const sharedRoot = grantedGroup.containerMutations[0];
  if (!sharedRoot) throw new Error("Expected shared root mutation");
  const storedSharedRoot = await withStoredContainerMutation(sharedRoot);
  const sharedRootBundle = accessManifestFromResponse(storedSharedRoot);
  const sharedRootKek = kekStateFromResponse(storedSharedRoot);
  const childRes = await createChild({
    parent: sharedRootBundle,
    parentKekState: sharedRootKek,
    signer: owner,
  });
  const childId = childRes.containerId;
  const freshRootRekey = await buildBareRekeyMutation(
    owner,
    root.kekState.containerId,
  );
  const childProjection = await fetchContainerProjection(owner, childId);
  const childStageReq = await buildRekeyRequest({
    parentKekState: freshRootRekey.kekState,
    previous: childProjection.bundle,
    previousContainerPath: [freshRootRekey.bundle, childProjection.bundle],
    previousKekState: childProjection.kekState,
    signer: owner,
  });
  const policyStage = await createContainerRotationStage(owner.token, {
    expectedContainerIds: [childId],
    organizationId: rootOrgId,
    targetContainerId: root.kekState.containerId,
  });
  const beforePolicyAdvance = await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(
      owner.token,
      policyStage.stageId,
      [{ containerId: childId, request: childStageReq }],
    ),
    200,
  );
  expect(beforePolicyAdvance.staleContainerIds).toEqual([]);

  // Advance `groupId` to version 3 (rekeying root while leaving `childId`'s
  // manifest head untouched).
  await putGroupPrincipalPolicy({
    actor: owner,
    grants: [...grantedGroup.policy.grants],
    keyEpoch: grantedGroup.policy.keyEpoch + 1,
    members: grantedGroup.policy.projection.map((member) => ({
      userId: member.userId,
    })),
    prepareContainerMutations: async ({ policy }) => [
      (
        await buildRootContainerRekeyMutation({
          previous: {
            bundle: sharedRootBundle,
            kekState: sharedRootKek,
            principalPolicies: [...root.principalPolicies, grantedGroup.policy],
          },
          replacementPrincipalPolicy: policy,
          signer: owner,
        })
      ).request,
    ],
    prevStateHash: grantedGroup.stateHash,
    principalId: groupId,
    projection: [...grantedGroup.policy.projection],
    signedAt: new Date("2026-05-01T00:00:00.000Z").toISOString(),
    version: grantedGroup.policy.version + 1,
  });

  const afterPolicyAdvance = await expectCarriedRekeyStageStatus(
    await getCarriedRekeyStageRequest(owner.token, policyStage.stageId),
    200,
  );
  expect(afterPolicyAdvance.staleContainerIds).toEqual([childId]);

  // Promotion with a freshly built root rekey also refuses with
  // CARRIED_REKEY_STAGE_STALE citing the stale child.
  const rootRekeyAfterPolicyAdvance = await buildBareRekeyMutation(
    owner,
    root.kekState.containerId,
  );
  const staleByGroupPolicy = await rekeyContainerWithStage(
    owner.token,
    root.kekState.containerId,
    rootRekeyAfterPolicyAdvance.request,
    policyStage.stageId,
  );
  expect(staleByGroupPolicy.status).toBe(409);
  expect(await staleByGroupPolicy.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.stale,
    staleContainerIds: [childId],
  });
}, 180_000);
