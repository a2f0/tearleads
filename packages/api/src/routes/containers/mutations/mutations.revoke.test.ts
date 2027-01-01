import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  kekStateFromResponse,
  revokeUser,
  shareWithUser,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  firstContainerTombstone as firstTombstone,
  readSingleContainerParentLane as readLane,
} from "../../../../test/helpers/containers/containerParentLaneQuery";
import {
  expectLaneBaselineContains,
  expectSingleContainerTombstoneDelta,
  expectWatermarkMatchesFirstTombstone,
} from "../../../../test/helpers/containers/laneFixtures";
import {
  arrangeGroupSharedChild,
  createChildUnder,
  postContainerRevoke,
} from "../../../../test/helpers/containers/mutationFixtures";
import { putGroupPrincipalPolicy } from "../../../../test/helpers/principals/groupPolicyContainerCommits";

function expectRevokedChildTombstoneDelta(input: {
  readonly containerId: string;
  readonly recipientToken: string;
  readonly rootContainerId: string;
  readonly watermark: Awaited<
    ReturnType<typeof expectLaneBaselineContains>
  >["nextWatermark"];
}) {
  return expectSingleContainerTombstoneDelta({
    containerId: input.containerId,
    depth: 1,
    reason: "access_revoked",
    token: input.recipientToken,
    tombstoneParentId: input.rootContainerId,
    watermark: input.watermark,
  });
}

test("POST /containers/:containerId/revoke advances the KEK epoch", async () => {
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  const shared = await shareWithUser({
    ancestors: [root.bundle],
    head: created,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });
  // A discovery the recipient already applied can have a later entity clock
  // than this revocation, even though the revocation commits afterwards.
  const cachedUpdatedAt = new Date(Date.now() + 60_000);
  await db
    .update(containers)
    .set({ updatedAt: cachedUpdatedAt })
    .where(eq(containers.id, created.containerId));
  const recipientBaseline = await expectLaneBaselineContains({
    containerId: created.containerId,
    token: recipient.token,
  });

  expect(
    recipientBaseline.items.find(({ id }) => id === created.containerId)
      ?.updatedAt,
  ).toBe(cachedUpdatedAt.toISOString());

  const revoked = await revokeUser({
    ancestors: [root.bundle],
    head: shared,
    parentKekState: root.kekState,
    revokedUser: recipient,
    signer: owner,
  });

  const recipientDelta = await expectRevokedChildTombstoneDelta({
    containerId: created.containerId,
    recipientToken: recipient.token,
    rootContainerId: root.kekState.containerId,
    watermark: recipientBaseline.nextWatermark,
  });
  expect(Date.parse(firstTombstone(recipientDelta).updatedAt)).toBeLessThan(
    cachedUpdatedAt.getTime(),
  );
  expectWatermarkMatchesFirstTombstone(recipientDelta);

  expect(revoked.manifestHead.epoch).toBe(3);
  expect(revoked.containerKek.containerKeyEpoch).toBe(2);
  expect(revoked.containerKek.containerKeyEpochId).not.toBe(
    shared.containerKek.containerKeyEpochId,
  );
  expect(revoked.containerKek.recipientTargets).toEqual([
    {
      recipientKind: "container",
      recipientId: root.kekState.containerId,
      recipientKeyEpochId: root.kekState.containerKeyEpochId,
      recipientKeyFingerprint: root.kekState.keyEpochHash,
    },
  ]);
});

test("group grant revoke requires and commits with principal rotation", async () => {
  const {
    created,
    grantedGroup,
    groupPrincipalId,
    owner,
    recipient,
    recipientBaseline,
    root,
    shared,
  } = await arrangeGroupSharedChild();

  const { request: revokeRequest, response } = await postContainerRevoke({
    ancestors: [root.bundle],
    head: shared,
    parentKekState: root.kekState,
    revokedGrant: {
      subjectType: "group",
      subjectId: groupPrincipalId,
    },
    signer: owner,
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Group grants must be revoked atomically with principal rotation",
  });

  revokeRequest.principalPolicyRefs = revokeRequest.principalPolicyRefs.filter(
    (ref) => ref.principalId !== groupPrincipalId,
  );
  await putGroupPrincipalPolicy({
    actor: owner,
    containerMutations: [revokeRequest],
    grants: [],
    keyEpoch: grantedGroup.policy.keyEpoch + 1,
    members: grantedGroup.policy.projection.map((member) => ({
      userId: member.userId,
    })),
    prevStateHash: grantedGroup.policy.stateHash,
    principalId: groupPrincipalId,
    projection: [...grantedGroup.policy.projection],
    version: grantedGroup.policy.version + 1,
  });

  await expectRevokedChildTombstoneDelta({
    containerId: created.containerId,
    recipientToken: recipient.token,
    rootContainerId: root.kekState.containerId,
    watermark: recipientBaseline.nextWatermark,
  });
});

test("POST /containers/:containerId/revoke skips tombstones while access remains inherited", async () => {
  const { child, owner, recipient, root } = await arrangeRootChild();
  const sharedChild = await shareWithUser({
    ancestors: [root.bundle],
    head: child,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });
  const sharedChildBundle = accessManifestFromResponse(sharedChild);
  const sharedChildKekState = kekStateFromResponse(sharedChild);
  const grandchild = await createChildUnder({
    ancestors: [root.bundle],
    parent: sharedChild,
    signer: owner,
  });
  const grandchildPlacement = {
    ancestors: [root.bundle, sharedChildBundle],
    parentKekState: sharedChildKekState,
  };
  const sharedGrandchild = await shareWithUser({
    ...grandchildPlacement,
    head: grandchild,
    recipient,
    signer: owner,
  });

  const recipientBaseline = await readLane({ token: recipient.token });
  expect(
    recipientBaseline.items.map((container: { id: string }) => container.id),
  ).toEqual(
    expect.arrayContaining([child.containerId, grandchild.containerId]),
  );
  expect(recipientBaseline.nextWatermark).not.toBeNull();

  await revokeUser({
    ...grandchildPlacement,
    head: sharedGrandchild,
    revokedUser: recipient,
    signer: owner,
  });

  const recipientRootDelta = await readLane({
    token: recipient.token,
    watermark: recipientBaseline.nextWatermark,
  });
  expect(recipientRootDelta.tombstones).toEqual([]);
  expect(recipientRootDelta.nextWatermark).toEqual(
    recipientBaseline.nextWatermark,
  );

  const recipientChildLane = await readLane({
    parentId: child.containerId,
    token: recipient.token,
  });
  expect(
    recipientChildLane.items.map((container: { id: string }) => container.id),
  ).toContain(grandchild.containerId);
});
