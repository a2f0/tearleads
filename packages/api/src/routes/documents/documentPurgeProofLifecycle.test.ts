import { expect, test } from "bun:test";
import type { VerifiedContainerKekState } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import {
  isContainerMutationResponse,
  isDocumentPurgeProofResponse,
} from "@tearleads/validators/response";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import { postDocumentPurge } from "../../../test/helpers/documentPurge";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  decodeServedDocumentProjectionItem,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

function storedChildFixture(input: {
  readonly child: {
    readonly accessManifest: unknown;
    readonly containerKek: unknown;
  };
  readonly root: StoredRootFixture;
}): StoredRootFixture {
  return {
    bundle: input.child.accessManifest as AccessManifestBundleWire,
    kekState: input.child.containerKek as VerifiedContainerKekState,
    principalPolicies: input.root.principalPolicies,
  };
}

test("purge proof remains available after its container is deleted", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const childFixture = storedChildFixture({ child, root });
  const containerPath = [root.bundle, childFixture.bundle];
  const created = await createDocument({
    containerPath,
    owner,
    root: childFixture,
  });

  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath: containerPath,
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root: childFixture,
  });
  expect(purgeResponse.status).toBe(200);

  const deleteResponse = await routeApp.request(
    `/containers/${child.containerId}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${owner.token}` },
    },
  );
  expect(deleteResponse.status).toBe(200);

  const proofResponse = await routeApp.request(
    `/documents/${created.id}/purge`,
    { headers: { Authorization: `Bearer ${owner.token}` } },
  );
  expect(proofResponse.status).toBe(200);
  expect(isDocumentPurgeProofResponse(await proofResponse.json())).toBe(true);

  const invalidCheckpointResponse = await routeApp.request(
    `/documents/${created.id}/purge?documentCheckpointManifestHash=${"a".repeat(64)}`,
    { headers: { Authorization: `Bearer ${owner.token}` } },
  );
  expect(invalidCheckpointResponse.status).toBe(403);
});

test("document purge rejects a disconnected signed authorization path", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const firstChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const secondChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const firstChildFixture = storedChildFixture({ child: firstChild, root });
  const secondChildFixture = storedChildFixture({ child: secondChild, root });
  const created = await createDocument({
    containerPath: [root.bundle, secondChildFixture.bundle],
    owner,
    root: secondChildFixture,
  });

  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath: [
      root.bundle,
      firstChildFixture.bundle,
      secondChildFixture.bundle,
    ],
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root: secondChildFixture,
  });
  expect(purgeResponse.status).toBe(409);
  await expect(purgeResponse.json()).resolves.toEqual({
    error: "authorizingContainerPathRefs does not match container parent edges",
  });
});

test("document purge rejects a signed authorization path with omitted ancestors", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const childFixture = storedChildFixture({ child, root });
  const created = await createDocument({
    containerPath: [root.bundle, childFixture.bundle],
    owner,
    root: childFixture,
  });

  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath: [childFixture.bundle],
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root: childFixture,
  });
  expect(purgeResponse.status).toBe(409);
  await expect(purgeResponse.json()).resolves.toEqual({
    error: "authorizingContainerPathRefs does not start at a root container",
  });
});

test("purge proof retains the exact path that authorized inherited access", async () => {
  const owner = createTestUser();
  const writer = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(writer);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const childFixture = storedChildFixture({ child, root });
  const rootGrantRequest = await buildContainerGrantRequest({
    accessLevel: "write",
    parentKekState: null,
    previous: root.bundle,
    previousContainerPath: [root.bundle],
    previousKekState: root.kekState,
    recipient: writer,
    signer: owner,
  });
  const shareResponse = await routeApp.request(
    `/containers/${root.kekState.containerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(rootGrantRequest),
    },
  );
  expect(shareResponse.status).toBe(200);
  const shared = await shareResponse.json();
  if (!isContainerMutationResponse(shared)) {
    throw new Error("Expected shared root response");
  }
  const sharedRoot: StoredRootFixture = {
    bundle: await accessManifestFromContainerResponse(shared),
    kekState: await kekStateFromContainerResponse(shared),
    principalPolicies: root.principalPolicies,
  };
  const authorizingContainerPath = [sharedRoot.bundle, childFixture.bundle];
  const created = await createDocument({
    containerPath: authorizingContainerPath,
    owner,
    root: childFixture,
  });

  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath,
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner: writer,
    root: childFixture,
  });
  expect(purgeResponse.status, await purgeResponse.clone().text()).toBe(200);

  const proofResponse = await routeApp.request(
    `/documents/${created.id}/purge`,
    { headers: { Authorization: `Bearer ${writer.token}` } },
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
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const createRequest = await createDocumentRequest({ owner, root });
  const createResponse = await routeApp.request("/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(createRequest),
  });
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

  const replayResponse = await routeApp.request("/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(createRequest),
  });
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
