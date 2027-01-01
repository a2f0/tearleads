import { expect, test } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import { isDocumentPurgeProofResponse } from "@tearleads/validators/response";
import { deleteContainerAs } from "../../../../test/helpers/containers/containerDelete";
import {
  grantUserAccess,
  storedContainerFixture,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import { postJson } from "../../../../test/helpers/containers/postJson";
import {
  postDocumentPurge,
  requestDocumentPurgeProof,
} from "../../../../test/helpers/documents/documentPurge";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
  type StoredRootFixture,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../../test/helpers/registerUser";
import {
  decodeServedDocumentProjectionItem,
  queryDocumentWriterProjectionRequest,
} from "../../../../test/helpers/servedWriterProjection";

async function createChildFixture(owner: TestUser, root: StoredRootFixture) {
  return storedContainerFixture(
    await createChildContainer({ parent: root, signer: owner }),
    root,
  );
}

/** The owner's document in a new child of `root`, and its purge by the owner. */
async function createChildDocument(owner: TestUser, root: StoredRootFixture) {
  const child = await createChildFixture(owner, root);
  const created = await createDocument({
    containerPath: [root.bundle, child.bundle],
    owner,
    root: child,
  });
  const purge = (authorizingContainerPath: AccessManifestBundleWire[]) =>
    postDocumentPurge({
      authorizingContainerPath,
      documentId: created.id,
      documentManifestHash: created.manifestHash,
      owner,
      root: child,
    });
  return { child, created, purge };
}

test("purge proof remains available after its container is deleted", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const { child, created, purge } = await createChildDocument(owner, root);

  const purgeResponse = await purge([root.bundle, child.bundle]);
  expect(purgeResponse.status).toBe(200);

  const deleteResponse = await deleteContainerAs(
    child.kekState.containerId,
    owner,
  );
  expect(deleteResponse.status).toBe(200);

  const proofResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
  );
  expect(proofResponse.status).toBe(200);
  expect(isDocumentPurgeProofResponse(await proofResponse.json())).toBe(true);

  const invalidCheckpointResponse = await requestDocumentPurgeProof(
    created.id,
    owner.token,
    "a".repeat(64),
  );
  expect(invalidCheckpointResponse.status).toBe(403);
});

test("document purge rejects a disconnected signed authorization path", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const firstChild = await createChildFixture(owner, root);
  const { child, purge } = await createChildDocument(owner, root);

  const purgeResponse = await purge([
    root.bundle,
    firstChild.bundle,
    child.bundle,
  ]);
  expect(purgeResponse.status).toBe(409);
  await expect(purgeResponse.json()).resolves.toEqual({
    error: "authorizingContainerPathRefs does not match container parent edges",
  });
});

test("document purge rejects a signed authorization path with omitted ancestors", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const { child, purge } = await createChildDocument(owner, root);

  const purgeResponse = await purge([child.bundle]);
  expect(purgeResponse.status).toBe(409);
  await expect(purgeResponse.json()).resolves.toEqual({
    error: "authorizingContainerPathRefs does not start at a root container",
  });
});

test("purge proof retains the exact path that authorized inherited access", async () => {
  const owner = await registeredUser();
  const writer = await registeredUser();
  const root = await bootstrapRoot(owner);
  const child = await createChildFixture(owner, root);
  const sharedRoot = await grantUserAccess({
    accessLevel: "admin",
    container: root,
    recipient: writer,
    signer: owner,
  });
  const authorizingContainerPath = [sharedRoot.bundle, child.bundle];
  const created = await createDocument({
    containerPath: authorizingContainerPath,
    owner,
    root: child,
  });

  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath,
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner: writer,
    root: child,
  });
  expect(purgeResponse.status, await purgeResponse.clone().text()).toBe(200);

  const proofResponse = await requestDocumentPurgeProof(
    created.id,
    writer.token,
  );
  expect(proofResponse.status).toBe(200);
  const proof = await proofResponse.json();
  expect(isDocumentPurgeProofResponse(proof)).toBe(true);
  if (isDocumentPurgeProofResponse(proof)) {
    expect(
      proof.authorizingContainerPath.map((bundle) => bundle.manifestHash),
    ).toEqual(authorizingContainerPath.map((bundle) => bundle.manifestHash));
  }
});

test("a purged document cannot be resurrected by replaying its create", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const createRequest = await createDocumentRequest({ owner, root });
  const postCreate = () =>
    postJson({
      path: "/documents",
      request: createRequest,
      token: owner.token,
    });
  const createResponse = await postCreate();
  expect(createResponse.status).toBe(200);
  const created = await createResponse.json();
  if (!("id" in created) || typeof created.id !== "string") {
    throw new Error("Expected created document response");
  }

  const purgeResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: createRequest.expectedManifestHash,
    owner,
    root,
  });
  expect(purgeResponse.status).toBe(200);

  const replayResponse = await postCreate();
  expect(replayResponse.status).toBe(409);
  await expect(replayResponse.json()).resolves.toEqual({
    error: "Document was permanently purged",
  });

  const writerProjectionResponse = await queryDocumentWriterProjectionRequest(
    created.id,
    owner.token,
  );
  expect(writerProjectionResponse.status).toBe(200);
  expect(
    decodeServedDocumentProjectionItem(await writerProjectionResponse.json()),
  ).toMatchObject({
    documentId: created.id,
    failure: expect.objectContaining({ status: 404 }),
  });
});
