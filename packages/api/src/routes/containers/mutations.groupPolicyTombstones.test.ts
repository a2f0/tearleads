import { expect } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { userRecipientKey } from "../../../test/helpers/containerGrantMutation";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  kekStateFromResponse,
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

test("PUT /principals/group/:principalId/policy emits tombstones for removed group members", async () => {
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

  await putGroupPrincipalPolicy({
    actor: owner,
    keyEpoch: grantedGroup.policy.keyEpoch + 1,
    members: [{ userId: owner.userId }],
    prevStateHash: grantedGroup.stateHash,
    principalId: groupPrincipalId,
    principalKem: generateKemSeedAndKeyPair(),
    prepareContainerMutations: async ({ policy }) => [
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: accessManifestFromResponse(shared),
        previousContainerPath: [
          root.bundle,
          accessManifestFromResponse(shared),
        ],
        previousKekState: kekStateFromResponse(shared),
        replacementPrincipalPolicy: policy,
        signer: owner,
      }),
    ],
    signedAt: "2026-04-30T00:02:00.000Z",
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
  expect(recipientDelta.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: firstTombstone(recipientDelta).updatedAt,
  });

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

  const recipientBaseline = await readLane({ token: recipient.token });
  expect(
    recipientBaseline.items.map((container: { id: string }) => container.id),
  ).toContain(created.containerId);
  expect(recipientBaseline.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: expect.any(String),
  });

  await putGroupPrincipalPolicy({
    actor: owner,
    keyEpoch: grantedGroup.policy.keyEpoch + 1,
    members: [{ userId: owner.userId }],
    prevStateHash: grantedGroup.stateHash,
    principalId: groupPrincipalId,
    principalKem: generateKemSeedAndKeyPair(),
    prepareContainerMutations: async ({ policy }) => [
      await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: accessManifestFromResponse(groupShared),
        previousContainerPath: [
          root.bundle,
          accessManifestFromResponse(groupShared),
        ],
        previousKekState: kekStateFromResponse(groupShared),
        replacementPrincipalPolicy: policy,
        signer: owner,
      }),
    ],
    signedAt: "2026-04-30T00:03:00.000Z",
    version: grantedGroup.policy.version + 1,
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
