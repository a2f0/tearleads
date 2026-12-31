import { expect, test } from "bun:test";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import { buildChildCreateRequest } from "../../../test/helpers/containers/containerMutationArtifactKit";
import {
  expectMutationSuccess,
  grantUserAccess,
  postMutation,
  storedContainerFixture,
} from "../../../test/helpers/containers/containerMutationRoutes";
import {
  arrangeOwnerRoot,
  expectSystemSlotTakenTwice,
  postCompositeCreateRequest,
} from "../../../test/helpers/containers/createFixtures";
import {
  buildRootGrantRequest,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";

test("composite creation rejects a slot different from its signed state", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const container = await buildChildCreateRequest({
    root,
    signer: owner,
    systemSlot: `sys_v1_${"a".repeat(43)}`,
  });
  const response = await postCompositeCreateRequest(
    {
      systemSlot: `sys_v1_${"b".repeat(43)}`,
      container,
      metadataDocument: await createDocumentRequest({ owner, root }),
    },
    owner.token,
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "System slot does not match the signed container state",
  });
});

test("a root writer can create folders but cannot mint a system destination", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const writer = await registeredUser();
  const sharedRoot = await grantUserAccess({
    accessLevel: "write",
    container: root,
    recipient: writer,
    signer: owner,
  });
  for (const systemSlot of [null, `sys_v1_${"a".repeat(43)}`]) {
    const response = await postCompositeCreateRequest(
      await withMetadataDocumentForCreate({
        container: await buildChildCreateRequest({
          root: sharedRoot,
          signer: writer,
          systemSlot,
        }),
        parent: sharedRoot.bundle,
        signer: writer,
      }),
      writer.token,
    );
    expect(response.status).toBe(systemSlot === null ? 200 : 403);
  }
});

test("a read-only root recipient can verify destination roles", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const reader = await registeredUser();
  const shared = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${owner.rootContainerId}/share`,
      request: await buildRootGrantRequest({
        previous: root.bundle,
        previousKekState: root.kekState,
        recipient: reader,
        signer: owner,
        accessLevel: "read",
      }),
      token: owner.token,
    }),
  );
  const projection = await queryContainerWriterProjectionRequest(
    owner.rootContainerId,
    reader.token,
  );
  expect(projection.status).toBe(200);
  const body = decodeServedContainerProjection(await projection.json());
  expect(body.path.at(-1)?.state).toMatchObject({ parentContainerId: null });
  const readerRoot = storedContainerFixture(shared, root);
  const mutation = await postCompositeCreateRequest(
    await withMetadataDocumentForCreate({
      container: await buildChildCreateRequest({
        root: readerRoot,
        signer: reader,
        systemSlot: null,
      }),
      parent: readerRoot.bundle,
      signer: reader,
    }),
    reader.token,
  );
  expect(mutation.status).toBe(403);
});

test("duplicate signed system slots return a conflict", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const requests = await Promise.all(
    [0, 1].map(async () =>
      withMetadataDocumentForCreate({
        container: await buildChildCreateRequest({
          root,
          signer: owner,
          systemSlot: `sys_v1_${"d".repeat(43)}`,
        }),
        parent: root.bundle,
        signer: owner,
      }),
    ),
  );
  const responses = await Promise.all(
    requests.map((request) => postCompositeCreateRequest(request, owner.token)),
  );
  expect(responses.map((response) => response.status).sort()).toEqual([
    200, 409,
  ]);
});

test("a create for a taken system slot returns a final conflict without SQL", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const systemSlot = `sys_v1_${"e".repeat(43)}`;
  await expectSystemSlotTakenTwice(
    async () =>
      withMetadataDocumentForCreate({
        container: await buildChildCreateRequest({
          root,
          signer: owner,
          systemSlot,
        }),
        parent: root.bundle,
        signer: owner,
      }),
    owner.token,
  );
});

test("a compound create for a taken system slot returns the same final conflict", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const systemSlot = `sys_v1_${"f".repeat(43)}`;
  await expectSystemSlotTakenTwice(async () => {
    const containerId = crypto.randomUUID();
    const container = await buildCreateRequest({
      containerId,
      parent: root.bundle,
      parentKekState: root.kekState,
      signer: owner,
      systemSlot,
    });
    return {
      systemSlot,
      container,
      metadataDocument: await buildMetadataDocumentCreateRequest({
        containerId,
        containerRequest: container,
        parent: root.bundle,
        signer: owner,
      }),
    };
  }, owner.token);
});
