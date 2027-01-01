import { expect } from "bun:test";
import { userRecipientKey } from "../../../../test/helpers/containers/containerGrantMutation";
import {
  accessManifestFromResponse,
  arrangeRootChild,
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
  rotateGroupPolicyWithContainerRekey,
} from "../../../../test/helpers/containers/mutationFixtures";
import { expectedDiscoveryId } from "../../../../test/helpers/discoveryTimestamp";
import { shareWithNewGroup } from "../../../../test/helpers/principals/groupPolicyContainerCommits";

async function removeRecipientFromGroup(input: {
  readonly grantedGroup: Awaited<
    ReturnType<typeof shareWithNewGroup>
  >["grantedGroup"];
  readonly groupPrincipalId: string;
  readonly head: Awaited<ReturnType<typeof shareWithNewGroup>>["shared"];
  readonly owner: Awaited<ReturnType<typeof arrangeRootChild>>["owner"];
  readonly root: Awaited<ReturnType<typeof arrangeRootChild>>["root"];
  readonly signedAt: string;
}) {
  await rotateGroupPolicyWithContainerRekey({
    actor: input.owner,
    ancestors: [input.root.bundle],
    grantedGroup: input.grantedGroup,
    groupPrincipalId: input.groupPrincipalId,
    head: input.head,
    members: [{ userId: input.owner.userId }],
    parentKekState: input.root.kekState,
    signedAt: input.signedAt,
  });
}

test("PUT /principals/group/:principalId/policy emits tombstones for removed group members", async () => {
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

  await removeRecipientFromGroup({
    grantedGroup,
    groupPrincipalId,
    head: shared,
    owner,
    root,
    signedAt: "2026-04-30T00:02:00.000Z",
  });

  const recipientDelta = await expectSingleContainerTombstoneDelta({
    containerId: created.containerId,
    depth: 1,
    reason: "access_revoked",
    token: recipient.token,
    tombstoneParentId: root.kekState.containerId,
    watermark: recipientBaseline.nextWatermark,
  });
  expectWatermarkMatchesFirstTombstone(recipientDelta);

  const recipientParentLane = await readLane({
    parentId: root.kekState.containerId,
    token: recipient.token,
  });
  expect(recipientParentLane.tombstones).toContainEqual({
    containerId: created.containerId,
    depth: 1,
    parentId: root.kekState.containerId,
    reason: "access_revoked",
    updatedAt: firstTombstone(recipientDelta).updatedAt,
  });
});

test("PUT /principals/group/:principalId/policy skips tombstones while direct access remains", async () => {
  const { child: created, owner, recipient, root } = await arrangeRootChild();
  const directShared = await shareWithUser({
    ancestors: [root.bundle],
    head: created,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });
  const recipientKey = await userRecipientKey(recipient);
  const {
    grantedGroup,
    groupPrincipalId,
    shared: groupShared,
  } = await shareWithNewGroup({
    ancestors: [root.bundle],
    containerManifestHistory: [
      accessManifestFromResponse(created),
      accessManifestFromResponse(directShared),
    ],
    head: directShared,
    members: [{ userId: recipient.userId }],
    parentKekState: root.kekState,
    signer: owner,
    userRecipientKeys: [recipientKey],
  });

  const recipientBaseline = await expectLaneBaselineContains({
    containerId: created.containerId,
    token: recipient.token,
  });

  await removeRecipientFromGroup({
    grantedGroup,
    groupPrincipalId,
    head: groupShared,
    owner,
    root,
    signedAt: "2026-04-30T00:03:00.000Z",
  });

  const recipientDelta = await readLane({
    token: recipient.token,
    watermark: recipientBaseline.nextWatermark,
  });
  expect(recipientDelta.tombstones).toEqual([]);
  expect(
    recipientDelta.items.map((container: { id: string }) => container.id),
  ).toContain(created.containerId);
  expect(recipientDelta.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: expect.any(String),
  });
  expect(recipientDelta.nextWatermark).not.toEqual(
    recipientBaseline.nextWatermark,
  );
});
