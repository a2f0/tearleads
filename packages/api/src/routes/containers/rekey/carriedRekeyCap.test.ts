import { expect, test } from "bun:test";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import { MAX_STAGED_CARRIED_REKEYS } from "@tearleads/validators/util";
import {
  bootstrapCarryCapOrg,
  containerStructureOf,
  createChildWithState,
  createMidAndLeaf,
  expectCarriedRekeyLimitReached,
  manifestHeadHash,
  seedCarryNodes,
} from "../../../../test/helpers/containers/carriedRekeyCapSeed";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
} from "../../../../test/helpers/containers/containerCreateRequests";
import { buildContainerGrantRequest } from "../../../../test/helpers/containers/containerGrantMutation";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromResponse,
  expectMutationSuccess,
  kekStateFromResponse,
  postMutation,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import { postJson } from "../../../../test/helpers/containers/postJson";
import {
  createPureApiChild,
  fetchContainerProjection,
  movePureApiContainer,
  sharePureApiContainer,
} from "../../../../test/helpers/containers/pureApiContainerOps";

async function expectLeafAction(
  containerId: string,
  action: "rekey" | "revoke" | "share",
  request: ContainerMutationRequest,
  token: string,
) {
  const response = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${containerId}/${action}`,
      request,
      token,
    }),
  );
  return {
    bundle: accessManifestFromResponse(response),
    kekState: kekStateFromResponse(response),
  };
}

test("share enforces the 1,024 carry-node cap atomically while depth-1 share, revoke, and rekey never refuse", async () => {
  const { members, organizationId, owner, root } =
    await bootstrapCarryCapOrg(2);
  const [recipient, secondRecipient] = members;
  if (!recipient || !secondRecipient) throw new Error("Expected recipients");

  const { leaf: leaf1, mid: mid1 } = await createMidAndLeaf(root, owner);
  const { leaf: leaf2, mid: mid2 } = await createMidAndLeaf(root, owner);
  const depth1Target = await createChildWithState({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // Bring the org to 1,023 structural carry nodes.
  await seedCarryNodes(
    organizationId,
    root.kekState.containerId,
    MAX_STAGED_CARRIED_REKEYS - 1,
  );

  // 1,023 -> 1,024: first share of `leaf1` (adds `mid1`) succeeds.
  const leaf1AfterFirst = await expectLeafAction(
    leaf1.containerId,
    "share",
    await buildContainerGrantRequest({
      parentKekState: mid1.kekState,
      previous: leaf1.bundle,
      previousContainerPath: [root.bundle, mid1.bundle, leaf1.bundle],
      previousKekState: leaf1.kekState,
      recipient,
      signer: owner,
    }),
    owner.token,
  );

  // 1,024 -> 1,025: sharing `leaf2` (would add `mid2`) is refused atomically.
  const leaf2HeadBefore = await manifestHeadHash(
    "container",
    leaf2.containerId,
  );
  await expectCarriedRekeyLimitReached(
    await postMutation({
      path: `/containers/${leaf2.containerId}/share`,
      request: await buildContainerGrantRequest({
        parentKekState: mid2.kekState,
        previous: leaf2.bundle,
        previousContainerPath: [root.bundle, mid2.bundle, leaf2.bundle],
        previousKekState: leaf2.kekState,
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  expect(await manifestHeadHash("container", leaf2.containerId)).toBe(
    leaf2HeadBefore,
  );

  // At 1,024, adding a second grant to already-granted `leaf1` does not grow the
  // carry set and still succeeds.
  const leaf1AfterSecond = await expectLeafAction(
    leaf1.containerId,
    "share",
    await buildContainerGrantRequest({
      containerManifestHistory: [leaf1.bundle],
      parentKekState: mid1.kekState,
      previous: leaf1AfterFirst.bundle,
      previousContainerPath: [root.bundle, mid1.bundle, leaf1AfterFirst.bundle],
      previousKekState: leaf1AfterFirst.kekState,
      recipient: secondRecipient,
      signer: owner,
    }),
    owner.token,
  );

  // At 1,024, sharing a depth-1 container directly under root adds 0 carry nodes
  // and still succeeds.
  await expectLeafAction(
    depth1Target.containerId,
    "share",
    await buildContainerGrantRequest({
      parentKekState: root.kekState,
      previous: depth1Target.bundle,
      previousContainerPath: [root.bundle, depth1Target.bundle],
      previousKekState: depth1Target.kekState,
      recipient,
      signer: owner,
    }),
    owner.token,
  );

  // At 1,024, rekey and revoke NEVER refuse for the carry cap.
  const leaf1AfterRekey = await expectLeafAction(
    leaf1.containerId,
    "rekey",
    await buildRekeyRequest({
      parentKekState: mid1.kekState,
      previous: leaf1AfterSecond.bundle,
      previousContainerPath: [
        root.bundle,
        mid1.bundle,
        leaf1AfterSecond.bundle,
      ],
      previousKekState: leaf1AfterSecond.kekState,
      signer: owner,
    }),
    owner.token,
  );
  await expectLeafAction(
    leaf1.containerId,
    "revoke",
    await buildRevokeRequest({
      parentKekState: mid1.kekState,
      previous: leaf1AfterRekey.bundle,
      previousContainerPath: [root.bundle, mid1.bundle, leaf1AfterRekey.bundle],
      previousKekState: leaf1AfterRekey.kekState,
      revokedUser: secondRecipient,
      signer: owner,
    }),
    owner.token,
  );
}, 60_000);

test("move enforces the 1,024 carry-node cap atomically while move-to-root shrinks and unblocks", async () => {
  const { members, organizationId, owner, root } =
    await bootstrapCarryCapOrg(1);
  const [recipient] = members;
  if (!recipient) throw new Error("Expected recipient");
  const rootId = root.kekState.containerId;

  const mid1 = await createPureApiChild(owner, rootId);
  const leaf1 = await createPureApiChild(owner, mid1);
  const holder = await createPureApiChild(owner, rootId);
  const depth1Target = await createPureApiChild(owner, rootId);

  await sharePureApiContainer({
    accessLevel: "read",
    containerId: leaf1,
    recipient,
    signer: owner,
  });
  await sharePureApiContainer({
    accessLevel: "read",
    containerId: depth1Target,
    recipient,
    signer: owner,
  });

  // `mid1` already contributes 1 carry node; seed 1,023 more to hit 1,024.
  await seedCarryNodes(organizationId, rootId, MAX_STAGED_CARRIED_REKEYS - 1);

  // Moving granted `depth1Target` under `holder` would turn `holder` into
  // carry node #1,025 -> refused with 409 carried_rekey_limit_reached and
  // rolled back atomically.
  const targetBefore = await containerStructureOf(depth1Target);
  const [targetProj, holderProj] = await Promise.all([
    fetchContainerProjection(owner, depth1Target),
    fetchContainerProjection(owner, holder),
  ]);
  await expectCarriedRekeyLimitReached(
    await postMutation({
      path: `/containers/${depth1Target}/move`,
      request: await buildMoveRequest({
        destinationParent: holderProj.bundle,
        destinationParentKekState: holderProj.kekState,
        destinationParentPath: holderProj.path,
        previous: targetProj.bundle,
        previousContainerPath: targetProj.path,
        previousKekState: targetProj.kekState,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  expect(await containerStructureOf(depth1Target)).toEqual(targetBefore);

  // Moving `leaf1` directly under root shrinks carry nodes from 1,024 -> 1,023
  // (never refused).
  expect(
    await movePureApiContainer({
      containerId: leaf1,
      destinationParentContainerId: rootId,
      signer: owner,
    }),
  ).not.toBeNull();
  expect(await containerStructureOf(leaf1)).toEqual({
    depth: 1,
    parentId: rootId,
  });

  // Now at 1,023, moving `depth1Target` under `holder` (1,023 -> 1,024) succeeds.
  expect(
    await movePureApiContainer({
      containerId: depth1Target,
      destinationParentContainerId: holder,
      signer: owner,
    }),
  ).not.toBeNull();
  expect(await containerStructureOf(depth1Target)).toEqual({
    depth: 2,
    parentId: holder,
  });
}, 60_000);

test("container create with inline direct grant at depth 2 enforces the 1,024 carry-node cap atomically", async () => {
  const { members, organizationId, owner, root } =
    await bootstrapCarryCapOrg(1);
  const [recipient] = members;
  if (!recipient) throw new Error("Expected recipient");

  const mid = await createChildWithState({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // Fill the org to 1,024 structural carry nodes; creating a granted child under
  // ungranted `mid` would turn `mid` into carry node #1,025 -> 409 + rollback.
  await seedCarryNodes(
    organizationId,
    root.kekState.containerId,
    MAX_STAGED_CARRIED_REKEYS,
  );

  const containerId = crypto.randomUUID();
  const container = await buildCreateRequest({
    containerId,
    directUserGrant: recipient,
    parent: mid.bundle,
    parentContainerPath: [root.bundle, mid.bundle],
    parentKekState: mid.kekState,
    signer: owner,
  });
  const metadataDocument = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest: container,
    parent: mid.bundle,
    parentContainerPath: [root.bundle, mid.bundle],
    signer: owner,
  });
  const metadataDocumentId = String(
    Reflect.get(Object(container.body), "metadataDocumentId"),
  );

  await expectCarriedRekeyLimitReached(
    await postJson({
      path: "/containers/with-metadata-document",
      request: { container, metadataDocument },
      token: owner.token,
    }),
  );
  // Atomic rollback: neither container nor metadata document was persisted.
  expect(await containerStructureOf(containerId)).toBeNull();
  expect(await manifestHeadHash("container", containerId)).toBeNull();
  expect(await manifestHeadHash("document", metadataDocumentId)).toBeNull();
}, 60_000);
