import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { buildRevokeRequest } from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  createChild,
  kekStateFromResponse,
  postMutation,
  revokeUser,
  shareWithUser,
  test,
} from "../../../test/helpers/containerMutationRoutes";
import {
  firstContainerTombstone as firstTombstone,
  readSingleContainerParentLane as readLane,
} from "../../../test/helpers/containerParentLaneQuery";
import { expectedDiscoveryId } from "../../../test/helpers/discoveryTimestamp";
import {
  putGroupPrincipalPolicy,
  shareWithNewGroup,
} from "../../../test/helpers/groupPolicyContainerCommits";
import { joinOrg } from "../../../test/helpers/organizationMembership";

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
  const recipientBaseline = await readLane({ token: recipient.token });
  expect(
    recipientBaseline.items.map((container: { id: string }) => container.id),
  ).toContain(created.containerId);
  expect(recipientBaseline.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: expect.any(String),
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

  const recipientDelta = await readLane({
    token: recipient.token,
    watermark: recipientBaseline.nextWatermark,
  });
  expect(
    recipientDelta.items.map((container: { id: string }) => container.id),
  ).not.toContain(created.containerId);
  expect(recipientDelta.tombstones).toEqual([
    {
      containerId: created.containerId,
      depth: 1,
      parentId: root.kekState.containerId,
      reason: "access_revoked",
      updatedAt: expect.any(String),
    },
  ]);
  expect(Date.parse(firstTombstone(recipientDelta).updatedAt)).toBeLessThan(
    cachedUpdatedAt.getTime(),
  );
  expect(recipientDelta.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: firstTombstone(recipientDelta).updatedAt,
  });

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
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  await joinOrg(created.organizationId, owner, recipient);
  const { grantedGroup, groupPrincipalId, shared } = await shareWithNewGroup({
    ancestors: [root.bundle],
    head: created,
    members: [{ userId: recipient.userId }],
    parentKekState: root.kekState,
    signer: owner,
  });

  const recipientBaseline = await readLane({ token: recipient.token });
  expect(
    recipientBaseline.items.map((container: { id: string }) => container.id),
  ).toContain(created.containerId);
  expect(recipientBaseline.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: expect.any(String),
  });

  const sharedBundle = accessManifestFromResponse(shared);
  const revokeRequest = await buildRevokeRequest({
    parentKekState: root.kekState,
    previous: sharedBundle,
    previousContainerPath: [root.bundle, sharedBundle],
    previousKekState: kekStateFromResponse(shared),
    revokedGrant: {
      subjectType: "group",
      subjectId: groupPrincipalId,
    },
    signer: owner,
  });

  const response = await postMutation({
    path: `/containers/${created.containerId}/revoke`,
    request: revokeRequest,
    token: owner.token,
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

  const recipientDelta = await readLane({
    token: recipient.token,
    watermark: recipientBaseline.nextWatermark,
  });
  expect(
    recipientDelta.items.map((container: { id: string }) => container.id),
  ).not.toContain(created.containerId);
  expect(recipientDelta.tombstones).toEqual([
    {
      containerId: created.containerId,
      depth: 1,
      parentId: root.kekState.containerId,
      reason: "access_revoked",
      updatedAt: expect.any(String),
    },
  ]);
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
  const grandchild = await createChild({
    parent: sharedChildBundle,
    parentContainerPath: [root.bundle, sharedChildBundle],
    parentKekState: sharedChildKekState,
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
