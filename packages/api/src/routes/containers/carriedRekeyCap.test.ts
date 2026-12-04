import { expect, test } from "bun:test";
import { ContainerCarriedRekeyLimitError } from "@tearleads/client-sdk";
import { createTestUser } from "@tearleads/test-utils";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { MAX_ROTATION_CONTAINER_REKEYS } from "@tearleads/validators/util";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import {
  containerStructureOf,
  expectCarriedRekeyLimitReached,
  manifestHeadHash,
  seedCarryNodes,
} from "../../../test/helpers/carriedRekeyCapSeed";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
} from "../../../test/helpers/containerCreateRequests";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import {
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  createChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postJson,
  postMutation,
} from "../../../test/helpers/containerMutationRoutes";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";

test("share enforces the 256 carry-node cap atomically while depth-1 share, revoke, and rekey never refuse", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  const secondRecipient = createTestUser();
  for (const user of [owner, recipient, secondRecipient]) {
    await registerAndAuthenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const organizationId = String(
    Reflect.get(root.bundle.state, "organizationId"),
  );
  for (const member of [recipient, secondRecipient]) {
    await addOrganizationMember({ actor: owner, member, organizationId });
  }

  const mid1 = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const mid1Bundle = accessManifestFromResponse(mid1);
  const mid1Kek = kekStateFromResponse(mid1);
  const leaf1 = await createChild({
    parent: mid1Bundle,
    parentContainerPath: [root.bundle, mid1Bundle],
    parentKekState: mid1Kek,
    signer: owner,
  });

  const mid2 = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const mid2Bundle = accessManifestFromResponse(mid2);
  const mid2Kek = kekStateFromResponse(mid2);
  const leaf2 = await createChild({
    parent: mid2Bundle,
    parentContainerPath: [root.bundle, mid2Bundle],
    parentKekState: mid2Kek,
    signer: owner,
  });

  const depth1Target = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // Bring the org to 255 structural carry nodes.
  await seedCarryNodes(
    organizationId,
    root.kekState.containerId,
    MAX_ROTATION_CONTAINER_REKEYS - 1,
  );

  // 255 -> 256: first share of `leaf1` (adds `mid1`) succeeds.
  const leaf1Bundle1 = accessManifestFromResponse(leaf1);
  const leaf1Kek1 = kekStateFromResponse(leaf1);
  const leaf1Shared1 = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${leaf1.containerId}/share`,
      request: await buildContainerGrantRequest({
        parentKekState: mid1Kek,
        previous: leaf1Bundle1,
        previousContainerPath: [root.bundle, mid1Bundle, leaf1Bundle1],
        previousKekState: leaf1Kek1,
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );

  // 256 -> 257: sharing `leaf2` (would add `mid2`) is refused atomically.
  const leaf2Bundle = accessManifestFromResponse(leaf2);
  const leaf2HeadBefore = await manifestHeadHash(
    "container",
    leaf2.containerId,
  );
  await expectCarriedRekeyLimitReached(
    await postMutation({
      path: `/containers/${leaf2.containerId}/share`,
      request: await buildContainerGrantRequest({
        parentKekState: mid2Kek,
        previous: leaf2Bundle,
        previousContainerPath: [root.bundle, mid2Bundle, leaf2Bundle],
        previousKekState: kekStateFromResponse(leaf2),
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  expect(await manifestHeadHash("container", leaf2.containerId)).toBe(
    leaf2HeadBefore,
  );

  // At 256, adding a second grant to already-granted `leaf1` does not grow the
  // carry set and still succeeds.
  const leaf1Bundle2 = accessManifestFromResponse(leaf1Shared1);
  const leaf1Kek2 = kekStateFromResponse(leaf1Shared1);
  const leaf1Shared2 = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${leaf1.containerId}/share`,
      request: await buildContainerGrantRequest({
        containerManifestHistory: [leaf1Bundle1],
        parentKekState: mid1Kek,
        previous: leaf1Bundle2,
        previousContainerPath: [root.bundle, mid1Bundle, leaf1Bundle2],
        previousKekState: leaf1Kek2,
        recipient: secondRecipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );

  // At 256, sharing a depth-1 container directly under root adds 0 carry nodes
  // and still succeeds.
  const depth1Bundle1 = accessManifestFromResponse(depth1Target);
  await expectMutationSuccess(
    await postMutation({
      path: `/containers/${depth1Target.containerId}/share`,
      request: await buildContainerGrantRequest({
        parentKekState: root.kekState,
        previous: depth1Bundle1,
        previousContainerPath: [root.bundle, depth1Bundle1],
        previousKekState: kekStateFromResponse(depth1Target),
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );

  // At 256, rekey and revoke NEVER refuse for the carry cap.
  const leaf1Bundle3 = accessManifestFromResponse(leaf1Shared2);
  const leaf1Kek3 = kekStateFromResponse(leaf1Shared2);
  const leaf1Rekeyed = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${leaf1.containerId}/rekey`,
      request: await buildRekeyRequest({
        parentKekState: mid1Kek,
        previous: leaf1Bundle3,
        previousContainerPath: [root.bundle, mid1Bundle, leaf1Bundle3],
        previousKekState: leaf1Kek3,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  const leaf1Bundle4 = accessManifestFromResponse(leaf1Rekeyed);
  const leaf1Kek4 = kekStateFromResponse(leaf1Rekeyed);
  await expectMutationSuccess(
    await postMutation({
      path: `/containers/${leaf1.containerId}/revoke`,
      request: await buildRevokeRequest({
        parentKekState: mid1Kek,
        previous: leaf1Bundle4,
        previousContainerPath: [root.bundle, mid1Bundle, leaf1Bundle4],
        previousKekState: leaf1Kek4,
        revokedUser: secondRecipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
}, 60_000);

test("move enforces the 256 carry-node cap atomically while move-to-root shrinks and unblocks", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  for (const user of [owner, recipient]) {
    await registerAndAuthenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const organizationId = String(
    Reflect.get(root.bundle.state, "organizationId"),
  );
  await addOrganizationMember({
    actor: owner,
    member: recipient,
    organizationId,
  });

  const ctx = await createAncestorSdkContext(owner, organizationId, recipient);
  try {
    const createChildViaSdk = async (parentContainerId: string) => {
      const created = await ctx.containers.createRemoteContainer({
        ...ctx.mutation,
        parentContainerId,
      });
      if (!created) throw new Error("Expected child container");
      return created.containerId;
    };

    const mid1 = await createChildViaSdk(rootId);
    const leaf1 = await createChildViaSdk(mid1);
    const holder = await createChildViaSdk(rootId);
    const depth1Target = await createChildViaSdk(rootId);

    expect(
      await ctx.containers.shareRemoteContainer({
        ...ctx.mutation,
        accessLevel: "read",
        containerId: leaf1,
        recipientUserId: recipient.userId,
      }),
    ).not.toBeNull();
    expect(
      await ctx.containers.shareRemoteContainer({
        ...ctx.mutation,
        accessLevel: "read",
        containerId: depth1Target,
        recipientUserId: recipient.userId,
      }),
    ).not.toBeNull();

    // `mid1` already contributes 1 carry node; seed 255 more to hit 256.
    await seedCarryNodes(
      organizationId,
      rootId,
      MAX_ROTATION_CONTAINER_REKEYS - 1,
    );

    const moveResults: unknown[] = [];
    const submitMove = ctx.common.apiClient.moveContainerResult?.bind(
      ctx.common.apiClient,
    );
    if (!submitMove) throw new Error("Expected status-bearing move");
    ctx.common.apiClient.moveContainerResult = async (id, request) => {
      const result = await submitMove(id, request);
      moveResults.push(result);
      return result;
    };

    // Moving granted `depth1Target` under `holder` would turn `holder` into
    // carry node #257 -> refused with 409, surfaces ContainerCarriedRekeyLimitError,
    // and rolls back atomically.
    const targetBefore = await containerStructureOf(depth1Target);
    await expect(
      ctx.containers.moveRemoteContainer({
        ...ctx.mutation,
        containerId: depth1Target,
        destinationParentContainerId: holder,
      }),
    ).rejects.toBeInstanceOf(ContainerCarriedRekeyLimitError);
    expect(moveResults).toEqual([
      expect.objectContaining({
        code: CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached,
        ok: false,
        status: 409,
      }),
    ]);
    expect(await containerStructureOf(depth1Target)).toEqual(targetBefore);

    // Moving `leaf1` directly under root shrinks carry nodes from 256 -> 255
    // (never refused).
    expect(
      await ctx.containers.moveRemoteContainer({
        ...ctx.mutation,
        containerId: leaf1,
        destinationParentContainerId: rootId,
      }),
    ).not.toBeNull();
    expect(await containerStructureOf(leaf1)).toEqual({
      depth: 1,
      parentId: rootId,
    });

    // Now at 255, moving `depth1Target` under `holder` (255 -> 256) succeeds.
    expect(
      await ctx.containers.moveRemoteContainer({
        ...ctx.mutation,
        containerId: depth1Target,
        destinationParentContainerId: holder,
      }),
    ).not.toBeNull();
    expect(await containerStructureOf(depth1Target)).toEqual({
      depth: 2,
      parentId: holder,
    });
  } finally {
    ctx.close();
  }
}, 60_000);

test("container create with inline direct grant at depth 2 enforces the 256 carry-node cap atomically", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  for (const user of [owner, recipient]) {
    await registerAndAuthenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const organizationId = String(
    Reflect.get(root.bundle.state, "organizationId"),
  );
  await addOrganizationMember({
    actor: owner,
    member: recipient,
    organizationId,
  });

  const mid = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const midBundle = accessManifestFromResponse(mid);
  const midKek = kekStateFromResponse(mid);

  // Fill the org to 256 structural carry nodes; creating a granted child under
  // ungranted `mid` would turn `mid` into carry node #257 -> 409 + rollback.
  await seedCarryNodes(
    organizationId,
    root.kekState.containerId,
    MAX_ROTATION_CONTAINER_REKEYS,
  );

  const containerId = crypto.randomUUID();
  const container = await buildCreateRequest({
    containerId,
    directUserGrant: recipient,
    parent: midBundle,
    parentContainerPath: [root.bundle, midBundle],
    parentKekState: midKek,
    signer: owner,
  });
  const metadataDocument = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest: container,
    parent: midBundle,
    parentContainerPath: [root.bundle, midBundle],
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
